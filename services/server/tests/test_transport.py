"""Exercise real TCP/HTTP/WebSocket framing and the gateway's internal hop."""

import asyncio
import json
import socket
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx
import uvicorn
from websockets.asyncio.client import connect

from meeting_server.app import create_app
from meeting_server.engines import MockStt


@asynccontextmanager
async def running(app):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical", access_log=False,
        ws="websockets-sansio", lifespan="on", timeout_graceful_shutdown=5))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                if task.done():
                    await task
                    raise RuntimeError("Test server did not start")
                await asyncio.sleep(0.01)
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await task
        listener.close()


async def test_gateway_roundtrip_real_http_and_pcm_websocket(settings, headers, stt_start, summary_request):
    backend = create_app(settings)
    async with running(backend) as upstream:
        gateway_settings = replace(settings, role="gateway", internal_key=settings.api_keys[0],
                                   stt_url=upstream, summary_url=upstream)
        async with running(create_app(gateway_settings)) as base:
            async with httpx.AsyncClient(base_url=base, trust_env=False) as client:
                capabilities = await client.get("/v1/capabilities", headers=headers)
                assert capabilities.status_code == 200
                assert capabilities.json()["stt_ready"] and capabilities.json()["summary_ready"]
                assert capabilities.json()["stt_model_revision"] == "fixture-v1"
                assert capabilities.json()["summary_model_revision"] == "fixture-v1"
                assert (await client.get("/health/ready")).status_code == 200
                backend.state.stt_engine.ready = False
                assert (await client.get("/health/ready")).status_code == 503
                assert (await client.get("/health/live")).status_code == 200
                backend.state.stt_engine.ready = True
                result = await client.post("/v1/summary", headers=headers, json=summary_request)
                assert result.status_code == 200
                assert result.json()["model_info"]["engine"] == "mock"
                assert result.json()["changes"][0]["evidence"][0]["segment_id"] == "segment-1"
            async with connect(base.replace("http:", "ws:") + "/v1/stt", additional_headers=headers) as ws:
                # No ready ACK; send immediately. Maximum legal 22-second input
                # has 1 second of context on both sides of the owned 20 seconds.
                start = {**stt_start, "input_start_sample": 16000, "sample_count": 352000,
                         "owned_start_sample": 32000, "owned_end_sample": 352000}
                await ws.send(json.dumps(start))
                pcm = b"\x01\x00" * start["sample_count"]
                for offset in range(0, len(pcm), 32768):
                    await ws.send(pcm[offset:offset + 32768])
                await ws.send('{"type":"end"}')
                result = json.loads(await ws.recv())
                assert result["type"] == "result"
                assert result["segments"][0]["start_sample"] == start["owned_start_sample"]
                assert result["segments"][0]["end_sample"] == start["owned_end_sample"]
                assert result["raw_segments"][0]["start_sample"] == start["input_start_sample"]
                assert result["raw_segments"][0]["end_sample"] == start["input_start_sample"] + start["sample_count"]
                assert result["attempt_generation"] == start["attempt_generation"]
            async with httpx.AsyncClient(base_url=base, trust_env=False) as client:
                status = await client.get("/v1/status", headers=headers)
                assert status.status_code == 200 and status.json()["role"] == "gateway"
                assert status.json()["overall"] == "ready"
                for service in status.json()["services"].values():
                    assert service["metrics"]["completed"] == 1
                    assert service["metrics"]["active"] == 0


async def test_disconnect_and_new_generation_cannot_duplicate_running_stt(settings, headers, stt_start):
    started, release = asyncio.Event(), asyncio.Event()

    class SlowStt(MockStt):
        async def transcribe(self, pcm, request):
            started.set()
            await release.wait()
            return await super().transcribe(pcm, request)

    app = create_app(settings, stt_engine=SlowStt())
    async with running(app) as base:
        url = base.replace("http:", "ws:") + "/v1/stt"
        try:
            async with connect(url, additional_headers=headers) as first:
                await first.send(json.dumps(stt_start))
                await first.send(b"\x01\x00" * stt_start["sample_count"])
                await first.send('{"type":"end"}')
                await asyncio.wait_for(started.wait(), 2)
            async with connect(url, additional_headers=headers) as retry:
                await retry.send(json.dumps({**stt_start, "attempt_generation": 2}))
                result = json.loads(await retry.recv())
                assert result["error"]["code"] == "ALREADY_RUNNING"
                assert result["error"]["retryable"]
            assert len(app.state.stt_gate.active) == 1
        finally:
            release.set()
            if app.state.stt_gate.tasks:
                await asyncio.gather(*app.state.stt_gate.tasks)
        assert not app.state.stt_gate.active
