import asyncio
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.engines import MockStt, MockSummary
from meeting_server.errors import ServiceError


def test_dashboard_shell_is_public_but_status_requires_header_auth(settings, headers):
    with TestClient(create_app(settings)) as client:
        assert client.get("/", follow_redirects=False).headers["location"] == "/dashboard"
        for path, media_type in [("/dashboard", "text/html"), ("/dashboard/", "text/html"),
                                 ("/dashboard/app.js", "text/javascript"), ("/dashboard/style.css", "text/css")]:
            response = client.get(path)
            assert response.status_code == 200
            assert response.headers["content-type"].startswith(media_type)
            assert response.headers["cache-control"] == "no-store"
            assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
            assert settings.api_keys[0] not in response.text
        for path in ["/v1/status", "/v1/status?api_key=" + settings.api_keys[0]]:
            response = client.get(path)
            assert response.status_code == 401
            assert response.headers["cache-control"] == "no-store"
            assert "services" not in response.json()
        response = client.get("/v1/status", headers=headers)
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"


def test_status_tracks_actual_outcomes_without_retaining_inputs(settings, headers, summary_request, stt_start):
    class RecoveringSummary(MockSummary):
        fail = True

        async def summarize(self, request):
            if self.fail:
                raise ServiceError("SUMMARY_UNAVAILABLE", "PRIVATE_ERROR_DETAIL", 503, True)
            return await super().summarize(request)

    engine = RecoveringSummary()
    app = create_app(settings, summary_engine=engine)
    with TestClient(app) as client:
        assert client.post("/v1/summary", headers=headers, json=summary_request).status_code == 503
        failed = client.get("/v1/status", headers=headers).json()
        assert failed["overall"] == "attention"
        metrics = failed["services"]["summary"]["metrics"]
        assert metrics["failed"] == 1 and metrics["completed"] == 0
        assert metrics["last_outcome"] == "error" and metrics["last_error_code"] == "SUMMARY_UNAVAILABLE"
        engine.fail = False
        assert client.post("/v1/summary", headers=headers, json=summary_request).status_code == 200
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * 16000)
            ws.send_json({"type": "end"})
            assert ws.receive_json()["type"] == "result"
        response = client.get("/v1/status", headers=headers)
        data = response.json()
        assert data["overall"] == "ready" and data["uptime_seconds"] >= 0
        for kind in ("stt", "summary"):
            metrics = data["services"][kind]["metrics"]
            assert metrics["completed"] == 1 and metrics["active"] == 0
            assert metrics["last_outcome"] == "success" and metrics["last_error_code"] is None
            assert metrics["last_duration_ms"] >= 0 and metrics["average_duration_ms"] >= 0
            assert metrics["last_finished_at"]
        for private in (settings.api_keys[0], summary_request["request_id"], stt_start["job_id"],
                        summary_request["segments"][0]["text"], "PRIVATE_ERROR_DETAIL"):
            assert private not in response.text
    # A new process/app starts a new set of counters.
    with TestClient(create_app(settings)) as client:
        assert client.get("/v1/status", headers=headers).json()["services"]["summary"]["metrics"]["completed"] == 0


def test_invalid_stt_output_is_a_failure_in_status(settings, headers, stt_start):
    class InvalidStt(MockStt):
        async def transcribe(self, pcm, request):
            result = await super().transcribe(pcm, request)
            result.raw_segments[0].end_sample += 1
            return result

    with TestClient(create_app(settings, stt_engine=InvalidStt())) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * 16000)
            ws.send_json({"type": "end"})
            assert ws.receive_json()["error"]["code"] == "INVALID_MODEL_OUTPUT"
        metrics = client.get("/v1/status", headers=headers).json()["services"]["stt"]["metrics"]
        assert metrics["completed"] == 0 and metrics["failed"] == 1
        assert metrics["last_error_code"] == "INVALID_MODEL_OUTPUT"


async def test_status_shows_active_jobs_and_admission_rejections(settings, headers, summary_request):
    started, release = asyncio.Event(), asyncio.Event()

    class SlowSummary(MockSummary):
        async def summarize(self, request):
            started.set()
            await release.wait()
            return await super().summarize(request)

    app = create_app(settings, summary_engine=SlowSummary())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        active = asyncio.create_task(client.post("/v1/summary", headers=headers, json=summary_request))
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert (await client.post("/v1/summary", headers=headers, json=summary_request)).status_code == 409
            assert (await client.post("/v1/summary", headers=headers, json={**summary_request, "request_id": "other"})).status_code == 429
            metrics = (await client.get("/v1/status", headers=headers)).json()["services"]["summary"]["metrics"]
            assert metrics["active"] == metrics["capacity"] == 1
            assert metrics["duplicates"] == metrics["busy"] == 1
            assert metrics["completed"] == metrics["failed"] == 0
        finally:
            release.set()
            assert (await active).status_code == 200


def test_external_readiness_is_configuration_not_a_health_probe(settings, headers):
    external = replace(settings, mock=False, whisper_url="https://whisper.example/v1", whisper_key="private-whisper-key",
                       llm_url="https://llm.example/v1", llm_key="private-llm-key")
    with TestClient(create_app(external)) as client:
        response = client.get("/v1/status", headers=headers)
        assert response.status_code == 200
        for kind in ("stt", "summary"):
            service = response.json()["services"][kind]
            assert service["ready"] and service["mode"] == "external"
            assert service["readiness_scope"] == "configuration"
            assert service["metrics"]["last_outcome"] is None
        assert external.whisper_key not in response.text and external.llm_key not in response.text


@pytest.mark.parametrize("role", ["stt", "summary"])
def test_status_distinguishes_disabled_and_unready_services(settings, headers, role):
    app = create_app(replace(settings, role=role))
    with TestClient(app) as client:
        data = client.get("/v1/status", headers=headers).json()
        other = data["services"]["summary" if role == "stt" else "stt"]
        assert not other["enabled"] and other["mode"] == "disabled"
        assert data["overall"] == "ready"
        getattr(app.state, f"{role}_engine").ready = False
        assert client.get("/v1/status", headers=headers).json()["overall"] == "attention"


@pytest.mark.parametrize("failure", ["connection", "timeout", "unauthorized", "malformed", "oversized"])
async def test_gateway_retains_healthy_status_when_one_backend_fails(settings, headers, failure):
    with TestClient(create_app(settings)) as backend:
        fixture = backend.get("/v1/status", headers=headers).json()
    fixture["services"]["stt"]["endpoint"] = "https://user:password@whisper.example/v1?key=SECRET#fragment"
    fixture["services"]["stt"]["api_key"] = "DO_NOT_FORWARD"
    fixture["services"]["stt"]["metrics"]["job_ids"] = ["PRIVATE_JOB"]
    internal_key = "internal-key-not-for-production"

    def handle(request):
        assert request.headers["authorization"] == "Bearer " + internal_key
        assert request.url.path == "/v1/status"
        if request.url.host == "stt":
            return httpx.Response(200, json=fixture)
        if failure == "connection":
            raise httpx.ConnectError("PRIVATE_BACKEND_ERROR")
        if failure == "timeout":
            raise httpx.ReadTimeout("PRIVATE_BACKEND_ERROR")
        if failure == "unauthorized":
            return httpx.Response(401, text="PRIVATE_BACKEND_ERROR")
        if failure == "malformed":
            return httpx.Response(200, json={"services": "PRIVATE_BACKEND_ERROR"})
        return httpx.Response(200, content=b"X" * 65537)

    app = create_app(replace(settings, role="gateway", internal_key=internal_key))
    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as upstream:
        app.state.http = upstream
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.get("/v1/status", headers=headers)
    assert response.status_code == 200
    data = response.json()
    assert data["overall"] == "attention"
    assert data["services"]["stt"]["reachable"] and data["services"]["stt"]["ready"]
    assert data["services"]["stt"]["endpoint"] == "https://whisper.example/v1"
    assert not data["services"]["summary"]["reachable"]
    assert data["services"]["summary"]["metrics"] is None
    for private in (internal_key, "password", "SECRET", "DO_NOT_FORWARD", "PRIVATE_JOB", "PRIVATE_BACKEND_ERROR"):
        assert private not in response.text
