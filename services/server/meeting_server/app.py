import asyncio
import hmac
import json
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from websockets.asyncio.client import connect

from .admission import Inflight
from .dashboard import register_dashboard
from .contracts import (
    MAX_SAMPLES, SAMPLE_RATE, SttResult, SttStart, SummaryRequest, SummaryResult, without_links,
)
from .engines import FasterWhisperStt, MockStt, MockSummary, TranscriptionOutput, VllmOwner, VllmSummary
from .errors import ServiceError, invalid
from .settings import Settings
from .whisper_remote import RemoteWhisperStt
from .realtime import RealtimeStt


def authorized(header: str | None, settings: Settings) -> bool:
    if not header or not header.startswith("Bearer "):
        return False
    token = header[7:]
    return any(hmac.compare_digest(token.encode(), key.encode()) for key in settings.api_keys)


def require_auth(request: Request, settings: Settings):
    if not authorized(request.headers.get("authorization"), settings):
        raise ServiceError("UNAUTHORIZED", "서버 인증이 필요합니다.", 401)


async def read_json(request: Request, limit: int):
    data = bytearray()
    if request.headers.get("content-type", "").split(";", 1)[0].strip() != "application/json":
        raise invalid()
    try:
        async with asyncio.timeout(30):
            async for chunk in request.stream():
                if len(data) + len(chunk) > limit:
                    raise ServiceError("REQUEST_TOO_LARGE", "요청 크기 상한을 초과했습니다.", 413)
                data.extend(chunk)
        return json.loads(data)
    except asyncio.TimeoutError:
        raise ServiceError("INPUT_TIMEOUT", "요청 전송 시간이 초과되었습니다.", 408, True) from None
    except (ValueError, UnicodeError):
        raise invalid() from None
    finally:
        data.clear()


FEATURES_HEADER = "x-meetive-features"
LINKS_FEATURE = "summary-links"


def wants_links(request: Request) -> bool:
    # Older apps reject unknown change fields, so links are opt-in per request.
    features = request.headers.get(FEATURES_HEADER, "")
    return LINKS_FEATURE in {part.strip() for part in features.split(",")}


def result_json(result: SummaryResult, links: bool = False):
    output = result.model_dump()
    changes = []
    for change in output["changes"]:
        if change["client_key"] is None:
            del change["client_key"]
        changes.append(change if links else without_links(change))
    output["changes"] = changes
    return output


def backend_request_json(payload: SummaryRequest):
    # A summary backend may predate item links and forbids unknown item fields.
    data = payload.model_dump()
    data["items"] = [without_links(item) for item in data["items"]]
    return data


def create_app(settings: Settings | None = None, *, stt_engine=None, summary_engine=None) -> FastAPI:
    settings = settings or Settings.from_env()
    stt = stt_engine
    summary = summary_engine
    realtime = None
    if settings.role in {"all", "stt"} and stt is None:
        if not settings.mock and settings.realtime_model:
            realtime = RealtimeStt(settings)
        stt = (MockStt() if settings.mock else
               RemoteWhisperStt(settings) if settings.whisper_url else realtime or FasterWhisperStt(settings))
    if settings.role in {"all", "summary"} and summary is None:
        summary = (MockSummary() if settings.mock else
                   VllmSummary(settings, VllmOwner(settings) if settings.own_vllm else None))
    stt_gate, summary_gate = Inflight(2), Inflight(1)
    # Live sessions relay to an external Realtime API and never hold a final-job slot.
    live_gate = Inflight(settings.realtime_max_sessions)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # No request content is present during initialization. Fail startup if a
        # configured local model cannot load; never silently fall back to mock.
        if stt and hasattr(stt, "load"):
            await stt.load()
        if summary and hasattr(summary, "load"):
            await summary.load()
        app.state.http = httpx.AsyncClient(timeout=settings.request_timeout + 30, trust_env=False)
        try:
            yield
        finally:
            # Tasks retain their slot after a disconnected client, and finish
            # within bounded input/output limits. Process termination destroys
            # model memory when a container cannot complete its graceful stop.
            # A live caption has no value without its client; stop it immediately.
            for task in live_gate.tasks:
                task.cancel()
            tasks = stt_gate.tasks | summary_gate.tasks | live_gate.tasks
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            await app.state.http.aclose()
            if stt and hasattr(stt, "close"):
                await stt.close()
            if summary and hasattr(summary, "close"):
                await summary.close()

    app = FastAPI(title="Meetive inference", version="0.1.0", lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.stt_gate = stt_gate
    app.state.summary_gate = summary_gate
    app.state.live_gate = live_gate
    app.state.settings = settings
    app.state.stt_engine = stt
    app.state.summary_engine = summary
    register_dashboard(app, require_auth)

    @app.exception_handler(ServiceError)
    async def service_error(_request, error: ServiceError):
        headers = {"Cache-Control": "no-store"}
        if error.code == "TOO_MANY_ATTEMPTS":
            headers["Retry-After"] = "60"
        elif error.status in {429, 503}:
            headers["Retry-After"] = "2"
        return JSONResponse(error.payload(), status_code=error.status, headers=headers)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _error):
        return JSONResponse(invalid().payload(), status_code=400)

    @app.exception_handler(Exception)
    async def unhandled(_request, _error):
        # Never return or log exception repr: backend errors may embed inputs.
        error = ServiceError("INTERNAL_ERROR", "추론 요청 처리에 실패했습니다.", 500, True)
        return JSONResponse(error.payload(), status_code=500)

    @app.get("/health")
    @app.get("/health/live")
    async def health():
        return {"status": "ok"}

    @app.get("/health/ready")
    async def readiness():
        caps = await model_capabilities()
        ready = ((settings.role not in {"all", "gateway", "stt"} or caps["stt_ready"])
                 and (settings.role not in {"all", "gateway", "summary"} or caps["summary_ready"]))
        return JSONResponse({"status": "ready" if ready else "not_ready",
                             "stt_ready": caps["stt_ready"], "summary_ready": caps["summary_ready"]},
                            status_code=200 if ready else 503)

    async def backend_capabilities(url: str):
        try:
            response = await app.state.http.get(url + "/v1/capabilities", headers={
                "Authorization": "Bearer " + settings.internal_key,
            }, timeout=3)
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError):
            return {}

    async def model_capabilities():
        limits = {"protocol_version": 1, "max_stt_requests": 2, "max_summary_requests": 1,
                  "input_max_tokens": settings.input_max_tokens,
                  "sample_rate": SAMPLE_RATE, "max_stt_samples": MAX_SAMPLES, "max_stt_bytes": MAX_SAMPLES * 2,
                  "summary_output_max_tokens": settings.summary_max_tokens,
                  "summary_context_max_tokens": settings.summary_context_tokens}
        if settings.role == "gateway":
            stt_caps, llm_caps = await asyncio.gather(
                backend_capabilities(settings.stt_url), backend_capabilities(settings.summary_url))
            return {
                **limits, "stt_ready": bool(stt_caps.get("stt_ready", False)),
                "stt_realtime": stt_caps.get("stt_realtime") is True,
                "stt_audio": stt_caps.get("stt_audio") is True,
                "summary_ready": bool(llm_caps.get("summary_ready", False)),
                "stt_model": stt_caps.get("stt_model", settings.stt_model_name),
                "summary_model": llm_caps.get("summary_model", settings.summary_model),
                "stt_model_revision": stt_caps.get("stt_model_revision"),
                "summary_model_revision": llm_caps.get("summary_model_revision"),
            }
        summary_ready = bool(summary and summary.ready)
        if isinstance(summary, VllmSummary) and summary.owner and not summary.owner.alive():
            summary_ready = False
        return {
            **limits, "stt_ready": bool(stt and stt.ready), "summary_ready": summary_ready,
            "stt_realtime": realtime is not None, "stt_audio": isinstance(stt, RemoteWhisperStt),
            "stt_model": stt.info.model if stt else settings.stt_model_name,
            "summary_model": summary.info.model if summary else settings.summary_model,
            "stt_model_revision": stt.info.revision if stt else settings.stt_revision or None,
            "summary_model_revision": summary.info.revision if summary else settings.summary_revision or None,
        }

    @app.get("/v1/capabilities")
    async def capabilities(request: Request):
        require_auth(request, settings)
        return await model_capabilities()

    @app.post("/v1/summary")
    async def summarize(request: Request):
        require_auth(request, settings)
        raw = await read_json(request, settings.max_body_bytes)
        try:
            payload = SummaryRequest.model_validate(raw)
        except ValidationError:
            raise invalid() from None
        links = wants_links(request)
        if settings.role == "gateway":
            try:
                backend_headers = {"Authorization": "Bearer " + settings.internal_key}
                if links:
                    backend_headers[FEATURES_HEADER] = LINKS_FEATURE
                response = await app.state.http.post(settings.summary_url + "/v1/summary",
                    json=backend_request_json(payload), headers=backend_headers)
                if response.status_code != 200:
                    # Backends use the same whitelist errors. Never forward an
                    # arbitrary proxy error body that might echo meeting data.
                    body = response.json()
                    error = body.get("error", {})
                    return JSONResponse({"error": {
                        "code": error.get("code", "UPSTREAM_ERROR"),
                        "message": "추론 서버에서 요청을 처리하지 못했습니다.",
                        "retryable": bool(error.get("retryable", response.status_code >= 500)),
                    }}, status_code=response.status_code,
                        headers={"Retry-After": "2"} if response.status_code in {429, 503} else {})
                result = SummaryResult.model_validate(response.json())
                return result_json(result, links)
            except (httpx.HTTPError, ValueError):
                raise ServiceError("SUMMARY_UNAVAILABLE", "요약 서버에 연결하지 못했습니다.", 503, True) from None
        if summary is None or not summary.ready:
            raise ServiceError("SUMMARY_UNAVAILABLE", "요약 모델이 준비되지 않았습니다.", 503, True)
        summary_gate.acquire(payload.request_id)
        task = summary_gate.execute(payload.request_id, lambda: summary.summarize(payload))
        result = await asyncio.shield(task)
        return result_json(result, links)

    async def websocket_error(ws: WebSocket, error: ServiceError):
        try:
            await ws.send_json(error.payload())
            code = 4429 if error.status == 429 else 4401 if error.status == 401 else 4400 if error.status < 500 else 1011
            await ws.close(code=code)
        except (WebSocketDisconnect, RuntimeError):
            pass

    async def proxy_stt(ws: WebSocket, path="/v1/stt"):
        url = settings.stt_url.replace("https://", "wss://", 1).replace("http://", "ws://", 1) + path
        headers = {"Authorization": "Bearer " + settings.internal_key}
        if ws.headers.get(FEATURES_HEADER) == "realtime-backup":
            headers[FEATURES_HEADER] = "realtime-backup"
        try:
            async with connect(url, additional_headers=headers,
                               max_size=1_048_576, max_queue=2, open_timeout=5, close_timeout=5) as upstream:
                async def send():
                    while True:
                        message = await ws.receive()
                        if message["type"] == "websocket.disconnect":
                            return
                        await upstream.send(message.get("bytes") if message.get("bytes") is not None else message["text"])

                async def receive():
                    async for message in upstream:
                        if isinstance(message, str):
                            await ws.send_text(message)
                        else:
                            await ws.send_bytes(message)

                tasks = [asyncio.create_task(send()), asyncio.create_task(receive())]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
        except Exception:
            await websocket_error(ws, ServiceError("STT_UNAVAILABLE", "음성 인식 서버에 연결하지 못했습니다.", 503, True))

    @app.websocket("/v1/stt/live")
    async def live_transcription(ws: WebSocket):
        await ws.accept()
        if not authorized(ws.headers.get("authorization"), settings):
            await websocket_error(ws, ServiceError("UNAUTHORIZED", "서버 인증이 필요합니다.", 401))
            return
        if settings.role == "gateway":
            await proxy_stt(ws, "/v1/stt/live")
            return
        if realtime is None:
            await websocket_error(ws, ServiceError("STT_UNAVAILABLE", "실시간 인식 설정이 없습니다.", 503))
            return

        uploaded = asyncio.Event()

        async def frames():
            deadline = asyncio.get_running_loop().time() + settings.websocket_timeout
            total = 0
            while True:
                async with asyncio.timeout_at(deadline):
                    message = await ws.receive()
                if message["type"] == "websocket.disconnect":
                    raise WebSocketDisconnect()
                data = message.get("bytes")
                if data is None:
                    end = message.get("text", "")
                    if not total or len(end) > 64:
                        raise invalid()
                    if json.loads(end) != {"type": "end"}:
                        raise invalid()
                    uploaded.set()
                    return
                total += len(data)
                if not data or len(data) % 2 or len(data) > 16000 or total > MAX_SAMPLES * 2:
                    raise invalid()
                yield data

        async def partial(text):
            await ws.send_json({"type": "partial", "text": text})

        async def run():
            # Validate the first frame before starting a billable upstream session.
            source = frames()
            first = await anext(source)

            async def audio():
                yield first
                async for part in source:
                    yield part

            try:
                return await realtime.stream(audio(), partial)
            finally:
                await source.aclose()

        async def client_gone():
            # Only read after the upload finished; frames() owns receive() until then.
            await uploaded.wait()
            while (await ws.receive())["type"] != "websocket.disconnect":
                pass

        watcher = None
        try:
            key = "live/" + uuid4().hex
            live_gate.acquire(key)
            task = live_gate.execute(key, run)
            watcher = asyncio.create_task(client_gone())
            await asyncio.wait({task, watcher}, return_when=asyncio.FIRST_COMPLETED)
            if not task.done():
                # The desktop gave up on this turn. Free the slot and the upstream session.
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                return
            text, samples = task.result()
            await ws.send_json({"type": "done", "text": text, "sample_count": samples,
                                "model_info": realtime.info.model_dump()})
            await ws.close()
        except ServiceError as error:
            await websocket_error(ws, error)
        except WebSocketDisconnect:
            return
        except (ValueError, StopAsyncIteration):
            await websocket_error(ws, invalid())
        except Exception:
            await websocket_error(ws, ServiceError("STT_UNAVAILABLE", "실시간 인식에 실패했습니다.", 503, True))
        finally:
            if watcher and not watcher.done():
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)

    @app.websocket("/v1/stt")
    async def transcribe(ws: WebSocket):
        await ws.accept()
        if not authorized(ws.headers.get("authorization"), settings):
            await websocket_error(ws, ServiceError("UNAUTHORIZED", "서버 인증이 필요합니다.", 401))
            return
        if settings.role == "gateway":
            await proxy_stt(ws)
            try:
                await ws.close()
            except RuntimeError:
                pass
            return
        pcm = bytearray()
        key = None
        task = None
        acquired = False
        try:
            if stt is None or not stt.ready:
                raise ServiceError("STT_UNAVAILABLE", "음성 인식 모델이 준비되지 않았습니다.", 503, True)
            first = await asyncio.wait_for(ws.receive(), settings.websocket_timeout)
            if first["type"] == "websocket.disconnect":
                return
            text = first.get("text")
            if text is None or len(text.encode("utf-8")) > 65536:
                raise invalid()
            try:
                payload = SttStart.model_validate_json(text)
            except ValidationError:
                raise invalid() from None
            if payload.purpose == "preview" and stt is realtime:
                # Each preview would open a new billable Realtime session for the
                # whole open tail. Live captions already cover this configuration.
                raise ServiceError("PREVIEW_UNAVAILABLE", "실시간 인식 서버는 미리보기 요청을 받지 않습니다.", 409)
            # The PC increments attempt_generation after losing a connection.
            # The original job still owns this ID until GPU execution finishes.
            key = payload.job_id
            stt_gate.acquire(key)
            acquired = True
            upload_deadline = asyncio.get_running_loop().time() + settings.websocket_timeout
            while True:
                remaining = upload_deadline - asyncio.get_running_loop().time()
                message = await asyncio.wait_for(ws.receive(), max(0.001, remaining))
                if message["type"] == "websocket.disconnect":
                    return
                data = message.get("bytes")
                if data is not None:
                    if not data or len(data) % 2 or len(pcm) + len(data) > payload.sample_count * 2:
                        raise invalid()
                    pcm.extend(data)
                else:
                    if message.get("text") is None or len(message["text"]) > 64:
                        raise invalid()
                    try:
                        control = json.loads(message["text"])
                    except (ValueError, UnicodeError):
                        raise invalid() from None
                    if control != {"type": "end"}:
                        raise invalid()
                    if len(pcm) != payload.sample_count * 2:
                        raise invalid()
                    break
            audio = bytes(pcm)
            pcm.clear()

            async def recognize():
                engine = stt
                try:
                    if realtime is not None and engine is not realtime and payload.purpose == "final":
                        # Bound the Audio wait so a hung endpoint cannot consume the whole job.
                        async with asyncio.timeout(min(settings.whisper_fallback_timeout,
                                                       settings.request_timeout)):
                            output = await engine.transcribe(audio, payload)
                    else:
                        output = await engine.transcribe(audio, payload)
                except (ServiceError, TimeoutError) as error:
                    # A desktop with a matching completed live result already has its backup.
                    if (not realtime or engine is realtime or payload.purpose != "final"
                            or ws.headers.get(FEATURES_HEADER) == "realtime-backup"):
                        if isinstance(error, TimeoutError):
                            raise ServiceError("STT_UNAVAILABLE", "음성 인식 응답이 지연되었습니다.", 503, True) from None
                        raise
                    engine = realtime
                    output = await engine.transcribe(audio, payload)
                result = SttResult(job_id=payload.job_id, attempt_generation=payload.attempt_generation,
                    segments=output.segments if isinstance(output, TranscriptionOutput) else output,
                    raw_segments=output.raw_segments if isinstance(output, TranscriptionOutput) else None,
                    model_info=engine.info)
                if any(s.start_sample < payload.owned_start_sample or s.end_sample > payload.owned_end_sample for s in result.segments):
                    raise ServiceError("INVALID_MODEL_OUTPUT", "인식 결과의 음원 범위가 올바르지 않습니다.", 502, True)
                if any(s.start_sample < payload.input_start_sample or s.end_sample > payload.input_start_sample + payload.sample_count for s in result.raw_segments or []):
                    raise ServiceError("INVALID_MODEL_OUTPUT", "원래 인식 결과의 음원 범위가 올바르지 않습니다.", 502, True)
                return result

            task = stt_gate.execute(key, recognize)
            disconnect = asyncio.create_task(ws.receive())
            try:
                done, _ = await asyncio.wait({task, disconnect}, return_when=asyncio.FIRST_COMPLETED)
                if task not in done:
                    # Engine-owned bounded job finishes even after network loss.
                    # There is no saved result to fetch later; the PC retries.
                    return
                result = task.result()
            finally:
                if not disconnect.done():
                    disconnect.cancel()
                await asyncio.gather(disconnect, return_exceptions=True)
            await ws.send_json(result.model_dump(exclude_none=True))
            await ws.close()
        except ServiceError as error:
            await websocket_error(ws, error)
        except asyncio.TimeoutError:
            await websocket_error(ws, ServiceError("INPUT_TIMEOUT", "음성 요청 전송 시간이 초과되었습니다.", 408, True))
        except WebSocketDisconnect:
            pass
        except Exception:
            await websocket_error(ws, ServiceError("STT_FAILED", "음성 인식 처리에 실패했습니다.", 503, True))
        finally:
            pcm.clear()
            if acquired and key is not None and task is None:
                stt_gate.release(key)

    return app
