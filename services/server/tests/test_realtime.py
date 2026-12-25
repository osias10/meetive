import asyncio
import base64
import json
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from meeting_server.app import create_app
from meeting_server.realtime import RealtimeStt, _Resampler
from test_transport import running


@asynccontextmanager
async def upstream(protocol="vllm", *, drop=False, streaming=True, hang=False):
    received = []
    closed = asyncio.Event()

    async def provider(ws):
        async def read():
            return json.loads(await ws.recv())

        async def send(kind, **data):
            await ws.send(json.dumps({"type": kind, **data}))

        await send("session.created")
        update = await read()
        assert update["type"] == "session.update"
        assert ws.request.headers["Authorization"] == "Bearer live-secret"
        if protocol == "vllm":
            assert ws.request.path == "/prefix/v1/realtime?model=live"
            assert update["model"] == "live"
            assert await read() == {"type": "input_audio_buffer.commit"}
        else:
            assert ws.request.path == "/prefix/v1/realtime?intent=transcription"
            assert update["session"]["audio"]["input"]["format"]["rate"] == 24000
            await send("session.updated")
        buffer = bytearray()
        while True:
            frame = await read()
            if frame["type"] == "input_audio_buffer.commit":
                assert bool(frame.get("final")) == (protocol == "vllm")
                break
            assert frame["type"] == "input_audio_buffer.append"
            buffer.extend(base64.b64decode(frame["audio"], validate=True))
            if streaming:
                if protocol == "openai":
                    await send("conversation.item.input_audio_transcription.delta", item_id="a", delta="중간")
                else:
                    await send("transcription.delta", delta="중간")
            if drop:
                return
        received.append(bytes(buffer))
        if hang:
            await ws.wait_closed()
            closed.set()
            return
        if protocol == "openai":
            await send("input_audio_buffer.committed", item_id="a")
            if not streaming:
                # gpt-4o-transcribe with turn detection off transcribes only after commit.
                await send("conversation.item.input_audio_transcription.delta", item_id="a", delta="완")
            await send("conversation.item.input_audio_transcription.completed", item_id="a", transcript="완료")
        else:
            await send("transcription.done", text="완료")

    async with serve(provider, "127.0.0.1", 0) as server:
        upstream.closed = closed
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/prefix/v1", received


def live_settings(settings, url, **kwargs):
    return replace(settings, mock=False, role="stt", realtime_model="live", realtime_url=url,
                   realtime_key="live-secret", request_timeout=5, **kwargs)


@pytest.mark.parametrize("protocol", ["vllm", "openai"])
async def test_live_before_end_and_replay(settings, headers, stt_start, protocol):
    async with upstream(protocol) as (url, received):
        app = create_app(live_settings(settings, url, realtime_protocol=protocol))
        async with running(app) as base:
            async with httpx.AsyncClient(base_url=base, headers=headers, trust_env=False) as client:
                caps = (await client.get("/v1/capabilities")).json()
                assert caps["stt_realtime"] and not caps["stt_audio"] and caps["stt_ready"]
            endpoint = base.replace("http:", "ws:") + "/v1/stt"
            pcm = b"\x01\x00" * 8000
            async with connect(endpoint + "/live", additional_headers=headers) as ws:
                await ws.send(pcm)
                partial = json.loads(await asyncio.wait_for(ws.recv(), 2))
                assert partial == {"type": "partial", "text": "중간"}
                await ws.send('{"type":"end"}')
                while (event := json.loads(await ws.recv()))["type"] == "partial":
                    pass
                assert event["type"] == "done" and event["text"] == "완료"
                assert event["sample_count"] == 8000
            # Old desktop, imported file or a retried job. Trim neighbouring PCM.
            async with connect(endpoint, additional_headers=headers) as ws:
                await ws.send(json.dumps({**stt_start, "owned_start_sample": 8000}))
                await ws.send(bytes(16000) + pcm)
                await ws.send('{"type":"end"}')
                final = json.loads(await ws.recv())
                assert final["model_info"]["engine"] == protocol + "/realtime"
                assert not final["segments"][0]["needs_review"]
                assert final["segments"][0]["start_sample"] == 8000
                assert final["segments"][0]["text"] == "완료"
            assert received == [pcm if protocol == "vllm" else pcm + pcm[:8000]] * 2


async def test_audio_failure_uses_realtime_once(settings, headers, stt_start):
    async with upstream() as (url, received):
        app = create_app(live_settings(settings, url, whisper_url="https://audio.test"))
        engine = app.state.stt_engine
        await engine.client.aclose()
        engine.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(503, json={})))
        async with running(app) as base:
            for backup in (False, True):
                extra = {**headers, **({"X-Meetive-Features": "realtime-backup"} if backup else {})}
                async with connect(base.replace("http:", "ws:") + "/v1/stt", additional_headers=extra) as ws:
                    await ws.send(json.dumps(stt_start))
                    await ws.send(bytes(32000))
                    await ws.send('{"type":"end"}')
                    message = json.loads(await ws.recv())
                    if backup:
                        assert message["error"]["code"] == "STT_UNAVAILABLE"
                    else:
                        assert message["segments"][0]["text"] == "완료"
                        # The stored segment must name the engine that produced it.
                        assert message["model_info"]["engine"] == "vllm/realtime"
            assert len(received) == 1


async def test_partial_disconnect_never_returns_a_final(settings, headers):
    async with upstream(drop=True) as (url, _):
        app = create_app(live_settings(settings, url))
        async with running(app) as base:
            async with connect(base.replace("http:", "ws:") + "/v1/stt/live", additional_headers=headers) as ws:
                await ws.send(bytes(16000))
                assert json.loads(await ws.recv())["type"] == "partial"
                assert json.loads(await ws.recv())["error"]["code"] == "STT_UNAVAILABLE"
            assert not app.state.live_gate.active and not app.state.stt_gate.active


def test_live_authorization_and_validation(settings, headers):
    app = create_app(live_settings(settings, "https://live.test"))
    with TestClient(app) as client:
        with client.websocket_connect("/v1/stt/live") as ws:
            assert ws.receive_json()["error"]["code"] == "UNAUTHORIZED"
        with client.websocket_connect("/v1/stt/live", headers=headers) as ws:
            ws.send_bytes(b"x")
            assert ws.receive_json()["error"]["code"] == "INVALID_REQUEST"
        assert not app.state.live_gate.active


def test_keys_are_not_forwarded_to_another_server(settings):
    config = live_settings(settings, "https://other.test", whisper_url="https://audio.test", whisper_key="a")
    assert not RealtimeStt(replace(config, realtime_key="")).headers
    shared = RealtimeStt(replace(config, realtime_url="", realtime_key=""))
    assert shared.headers == {"Authorization": "Bearer a"}
    assert shared.url == "wss://audio.test/v1/realtime?model=live"


def test_resampling_is_frame_independent():
    data = bytes(range(256)) * 24
    a, b = _Resampler(), _Resampler()
    expected = a.push(data) + a.flush()
    assert len(expected) == len(data) * 3 // 2
    assert b.push(data[:42]) + b.push(data[42:]) + b.flush() == expected


async def test_both_unavailable_is_retryable_and_never_saves_partial(settings, headers, stt_start):
    async with upstream(drop=True) as (url, _):
        app = create_app(live_settings(settings, url, whisper_url="https://audio.test"))
        engine = app.state.stt_engine
        await engine.client.aclose()
        engine.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(503, json={})))
        async with running(app) as base:
            async with connect(base.replace("http:", "ws:") + "/v1/stt", additional_headers=headers) as ws:
                await ws.send(json.dumps(stt_start))
                await ws.send(bytes(32000))
                await ws.send('{"type":"end"}')
                result = json.loads(await ws.recv())
                assert result["error"]["retryable"] and result["error"]["code"] == "STT_UNAVAILABLE"
                assert "segments" not in result
            assert not app.state.stt_gate.active


async def test_gateway_proxies_live_connections_and_capabilities(settings, headers):
    async with upstream() as (url, received):
        async with running(create_app(live_settings(settings, url))) as backend:
            gateway = replace(settings, role="gateway", internal_key=settings.api_keys[0],
                              stt_url=backend, summary_url=backend)
            async with running(create_app(gateway)) as base:
                async with httpx.AsyncClient(base_url=base, headers=headers, trust_env=False) as client:
                    response = await client.get("/v1/capabilities")
                    assert response.json()["stt_realtime"] and not response.json()["stt_audio"]
                async with connect(base.replace("http:", "ws:") + "/v1/stt/live", additional_headers=headers) as ws:
                    await ws.send(bytes(8000))
                    assert json.loads(await ws.recv())["type"] == "partial"
                    await ws.send('{"type":"end"}')
                    assert json.loads(await ws.recv())["text"] == "완료"
                assert received == [bytes(8000)]


async def test_commit_only_openai_model_still_completes(settings, headers):
    async with upstream("openai", streaming=False) as (url, received):
        app = create_app(live_settings(settings, url, realtime_protocol="openai"))
        async with running(app) as base:
            async with connect(base.replace("http:", "ws:") + "/v1/stt/live", additional_headers=headers) as ws:
                await ws.send(bytes(8000))
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(ws.recv(), 0.3)
                await ws.send('{"type":"end"}')
                assert json.loads(await ws.recv()) == {"type": "partial", "text": "완"}
                done = json.loads(await ws.recv())
                assert done["type"] == "done" and done["text"] == "완료" and done["sample_count"] == 4000
        assert len(received) == 1


async def test_client_leaving_after_end_frees_slot_and_upstream(settings, headers):
    async with upstream(hang=True) as (url, received):
        app = create_app(live_settings(settings, url, realtime_max_sessions=1))
        async with running(app) as base:
            endpoint = base.replace("http:", "ws:") + "/v1/stt/live"
            async with connect(endpoint, additional_headers=headers) as ws:
                await ws.send(bytes(8000))
                await ws.send('{"type":"end"}')
                while not received:
                    await asyncio.sleep(0.01)
                assert app.state.live_gate.active
                # A second desktop is refused while the only live slot is used.
                async with connect(endpoint, additional_headers=headers) as other:
                    assert json.loads(await other.recv())["error"]["code"] == "BUSY"
                assert not app.state.stt_gate.active
            await asyncio.wait_for(upstream.closed.wait(), 3)
            for _ in range(100):
                if not app.state.live_gate.active:
                    break
                await asyncio.sleep(0.01)
            assert not app.state.live_gate.active


async def test_live_sessions_do_not_block_final_jobs(settings, headers, stt_start):
    async with upstream(hang=True) as (url, received):
        app = create_app(live_settings(settings, url))
        async with running(app) as base:
            endpoint = base.replace("http:", "ws:") + "/v1/stt"
            sessions = []
            for _ in range(2):
                ws = await connect(endpoint + "/live", additional_headers=headers)
                await ws.send(bytes(8000))
                sessions.append(ws)
            while len(app.state.live_gate.active) < 2:
                await asyncio.sleep(0.01)
            async with connect(endpoint, additional_headers=headers) as ws:
                await ws.send(json.dumps(stt_start))
                await ws.send(bytes(32000))
                await ws.send('{"type":"end"}')
                # Upstream hangs, but the final job was admitted rather than refused as BUSY.
                for _ in range(200):
                    if app.state.stt_gate.active:
                        break
                    await asyncio.sleep(0.01)
                assert app.state.stt_gate.active == {"job-1"}
            for ws in sessions:
                await ws.close()


async def test_realtime_only_server_rejects_previews(settings, headers, stt_start):
    async with upstream() as (url, received):
        app = create_app(live_settings(settings, url))
        async with running(app) as base:
            async with connect(base.replace("http:", "ws:") + "/v1/stt", additional_headers=headers) as ws:
                await ws.send(json.dumps({**stt_start, "purpose": "preview"}))
                assert json.loads(await ws.recv())["error"]["code"] == "PREVIEW_UNAVAILABLE"
            assert not received and not app.state.stt_gate.active


async def test_gateway_forwards_realtime_backup_header(settings, headers, stt_start):
    async with upstream() as (url, received):
        backend_app = create_app(live_settings(settings, url, whisper_url="https://audio.test"))
        engine = backend_app.state.stt_engine
        await engine.client.aclose()
        engine.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(503, json={})))
        async with running(backend_app) as backend:
            gateway = replace(settings, role="gateway", internal_key=settings.api_keys[0],
                              stt_url=backend, summary_url=backend)
            async with running(create_app(gateway)) as base:
                extra = {**headers, "X-Meetive-Features": "realtime-backup"}
                async with connect(base.replace("http:", "ws:") + "/v1/stt", additional_headers=extra) as ws:
                    await ws.send(json.dumps(stt_start))
                    await ws.send(bytes(32000))
                    await ws.send('{"type":"end"}')
                    assert json.loads(await ws.recv())["error"]["code"] == "STT_UNAVAILABLE"
        # The desktop already holds the live result; the PCM is not sent to Realtime again.
        assert not received
