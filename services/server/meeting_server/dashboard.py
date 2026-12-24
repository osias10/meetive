"""Authenticated operational snapshots, without meeting content or credentials."""

import asyncio
import hmac
import json
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit, urlunsplit

import httpx
from fastapi import Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .errors import ServiceError


ASSETS = Path(__file__).parent / "dashboard"
SESSION_COOKIE = "meetive_dashboard_session"
SESSION_SECONDS = 12 * 60 * 60
PAGE_HEADERS = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
                               "connect-src 'self'; img-src 'self'; base-uri 'none'; "
                               "form-action 'self'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


class Metrics(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    active: int = Field(ge=0)
    capacity: int = Field(ge=1)
    completed: int = Field(ge=0)
    failed: int = Field(ge=0)
    busy: int = Field(ge=0)
    duplicates: int = Field(ge=0)
    average_duration_ms: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    last_duration_ms: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    last_finished_at: str | None = Field(default=None, max_length=64)
    last_outcome: Literal["success", "error"] | None = None
    last_error_code: Literal["STT_UNAVAILABLE", "SUMMARY_UNAVAILABLE", "INVALID_MODEL_OUTPUT",
                             "INPUT_TOO_LARGE", "SUMMARY_TRUNCATED", "STT_FAILED", "INFERENCE_FAILED"] | None = None


class ServiceStatus(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    kind: Literal["stt", "summary"]
    enabled: bool
    reachable: bool = True
    ready: bool
    mode: Literal["mock", "external", "local", "disabled", "unknown"]
    readiness_scope: Literal["configuration", "engine", "unknown"]
    model: str | None = Field(default=None, max_length=512)
    revision: str | None = Field(default=None, max_length=512)
    endpoint: str | None = Field(default=None, max_length=4096)
    uptime_seconds: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    metrics: Metrics | None = None


class LoginBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=1024)


def safe_endpoint(value: str | None) -> str | None:
    if not value:
        return None
    try:
        url = urlsplit(value)
        if url.scheme not in {"http", "https"} or not url.hostname:
            return None
        # Credentials and query strings never belong in the operational view.
        host = f"[{url.hostname}]" if ":" in url.hostname else url.hostname
        authority = host + (f":{url.port}" if url.port else "")
        return urlunsplit((url.scheme, authority, url.path, "", ""))
    except ValueError:
        return None


def register_dashboard(app, authenticate):
    started = time.monotonic()
    started_at = datetime.now(timezone.utc).isoformat()
    settings = app.state.settings
    sessions: dict[str, float] = {}
    failures: dict[str, list[float]] = {}

    def valid_session(request: Request) -> bool:
        token = request.cookies.get(SESSION_COOKIE, "")
        expires = sessions.get(token, 0)
        if expires and expires > time.time():
            return True
        if token:
            sessions.pop(token, None)
        return False

    def require_dashboard_post(request: Request):
        # Cross-origin forms cannot supply this header, and no CORS is enabled.
        if request.headers.get("x-meetive-dashboard") != "1":
            raise ServiceError("INVALID_REQUEST", "로그인 요청 형식이 올바르지 않습니다.", 400)
        origin = request.headers.get("origin")
        if origin:
            parsed = urlsplit(origin)
            if parsed.scheme not in {"http", "https"} or parsed.netloc != request.headers.get("host"):
                raise ServiceError("INVALID_REQUEST", "로그인 요청 출처가 올바르지 않습니다.", 403)

    async def login_body(request: Request) -> LoginBody:
        if request.headers.get("content-type", "").split(";", 1)[0].strip() != "application/json":
            raise ServiceError("INVALID_REQUEST", "로그인 요청 형식이 올바르지 않습니다.", 400)
        data = bytearray()
        try:
            async with asyncio.timeout(10):
                async for chunk in request.stream():
                    if len(data) + len(chunk) > 4096:
                        raise ServiceError("REQUEST_TOO_LARGE", "로그인 요청이 너무 큽니다.", 413)
                    data.extend(chunk)
            return LoginBody.model_validate_json(data)
        except TimeoutError:
            raise ServiceError("INPUT_TIMEOUT", "로그인 요청 시간이 초과되었습니다.", 408, True) from None
        except (ValidationError, ValueError):
            raise ServiceError("INVALID_REQUEST", "로그인 요청 형식이 올바르지 않습니다.", 400) from None
        finally:
            data.clear()

    @app.post("/dashboard/login", include_in_schema=False)
    async def login(request: Request):
        require_dashboard_post(request)
        body = await login_body(request)
        if not settings.dashboard_user:
            raise ServiceError("DASHBOARD_NOT_CONFIGURED", "대시보드 로그인 계정이 설정되지 않았습니다.", 503)
        # Nginx overwrites X-Real-IP; direct local development uses the socket peer.
        source = request.headers.get("x-real-ip") or (request.client.host if request.client else "unknown")
        now = time.monotonic()
        recent = [value for value in failures.get(source, []) if now - value < 60]
        if len(recent) >= 5:
            failures[source] = recent
            raise ServiceError("TOO_MANY_ATTEMPTS", "잠시 후 다시 로그인해 주세요.", 429, True)
        if not (hmac.compare_digest(body.username.encode("utf-8"), settings.dashboard_user.encode("utf-8")) and
                hmac.compare_digest(body.password.encode("utf-8"), settings.dashboard_password.encode("utf-8"))):
            recent.append(now)
            failures[source] = recent
            if len(failures) > 1024:
                failures.clear()
            raise ServiceError("INVALID_CREDENTIALS", "아이디 또는 비밀번호를 확인해 주세요.", 401)
        failures.pop(source, None)
        for token, expires in tuple(sessions.items()):
            if expires <= time.time():
                sessions.pop(token, None)
        if len(sessions) >= 128:
            sessions.pop(next(iter(sessions)))
        token = secrets.token_urlsafe(32)
        sessions[token] = time.time() + SESSION_SECONDS
        response = JSONResponse({"authenticated": True}, headers={"Cache-Control": "no-store"})
        response.set_cookie(SESSION_COOKIE, token, max_age=SESSION_SECONDS, path="/",
                            httponly=True, secure=settings.dashboard_cookie_secure, samesite="strict")
        return response

    @app.post("/dashboard/logout", include_in_schema=False)
    async def logout(request: Request):
        require_dashboard_post(request)
        sessions.pop(request.cookies.get(SESSION_COOKIE, ""), None)
        response = JSONResponse({"authenticated": False}, headers={"Cache-Control": "no-store"})
        response.delete_cookie(SESSION_COOKIE, path="/", secure=settings.dashboard_cookie_secure,
                               httponly=True, samesite="strict")
        return response

    @app.get("/", include_in_schema=False)
    async def root():
        return RedirectResponse("/dashboard", headers=PAGE_HEADERS)

    @app.get("/dashboard", include_in_schema=False)
    @app.get("/dashboard/", include_in_schema=False)
    async def page():
        return FileResponse(ASSETS / "index.html", media_type="text/html", headers=PAGE_HEADERS)

    @app.get("/dashboard/app.js", include_in_schema=False)
    async def javascript():
        return FileResponse(ASSETS / "app.js", media_type="text/javascript", headers=PAGE_HEADERS)

    @app.get("/dashboard/style.css", include_in_schema=False)
    async def stylesheet():
        return FileResponse(ASSETS / "style.css", media_type="text/css", headers=PAGE_HEADERS)

    def local_status(kind):
        engine = getattr(app.state, f"{kind}_engine")
        gate = getattr(app.state, f"{kind}_gate")
        external = (settings.whisper_url or settings.realtime_url) if kind == "stt" else settings.llm_url
        owner = getattr(engine, "owner", None)
        ready = bool(engine and engine.ready and (owner is None or owner.alive()))
        return ServiceStatus(
            kind=kind, enabled=engine is not None, ready=ready,
            mode="disabled" if engine is None else "mock" if settings.mock else "external" if external else "local",
            readiness_scope="configuration" if external and not settings.mock else "engine",
            model=engine.info.model if engine else None, revision=engine.info.revision if engine else None,
            endpoint=safe_endpoint(external) if external and not settings.mock else None,
            uptime_seconds=round(time.monotonic() - started, 1), metrics=Metrics(**gate.snapshot()),
        )

    async def backend_status(kind, url):
        try:
            async with asyncio.timeout(4):
                async with app.state.http.stream("GET", url.rstrip("/") + "/v1/status", headers={
                    "Authorization": "Bearer " + settings.internal_key,
                }, timeout=3) as response:
                    response.raise_for_status()
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(data) + len(chunk) > 65536:
                            raise ValueError("Status response too large")
                        data.extend(chunk)
                    body = json.loads(data)
                # Forward only validated status fields, never arbitrary backend JSON.
                if body["role"] not in {kind, "all"}:
                    raise ValueError("Unexpected backend role")
                result = ServiceStatus.model_validate(body["services"][kind])
                if result.kind != kind or not result.enabled:
                    raise ValueError("Backend does not serve this role")
                result.endpoint = safe_endpoint(result.endpoint)
                return result
        except (httpx.HTTPError, TimeoutError, ValueError, KeyError, TypeError):
            return ServiceStatus(kind=kind, enabled=True, reachable=False, ready=False,
                                 mode="unknown", readiness_scope="unknown")

    @app.get("/v1/status")
    async def status(request: Request):
        if request.headers.get("authorization") or not valid_session(request):
            authenticate(request, settings)
        if settings.role == "gateway":
            stt, summary = await asyncio.gather(backend_status("stt", settings.stt_url),
                                               backend_status("summary", settings.summary_url))
        else:
            stt, summary = local_status("stt"), local_status("summary")
        services = {"stt": stt, "summary": summary}
        attention = any(s.enabled and (not s.reachable or not s.ready or
                        (s.metrics and s.metrics.last_outcome == "error")) for s in services.values())
        return JSONResponse({
            "version": 1, "checked_at": datetime.now(timezone.utc).isoformat(),
            "started_at": started_at, "uptime_seconds": round(time.monotonic() - started, 1),
            "role": settings.role, "mock": settings.mock, "overall": "attention" if attention else "ready",
            "services": {kind: value.model_dump() for kind, value in services.items()},
        }, headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
