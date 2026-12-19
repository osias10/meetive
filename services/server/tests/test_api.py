import asyncio
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.engines import MockStt, MockSummary


def test_auth_is_required_on_both_protocols(settings, stt_start, summary_request):
    with TestClient(create_app(settings)) as client:
        assert client.get("/v1/capabilities").status_code == 401
        assert client.post("/v1/summary", json=summary_request).status_code == 401
        with client.websocket_connect("/v1/stt") as ws:
            assert ws.receive_json()["error"]["code"] == "UNAUTHORIZED"


@pytest.mark.parametrize("role", ["all", "stt", "summary"])
def test_liveness_and_readiness_are_role_aware(settings, headers, role):
    app = create_app(replace(settings, role=role))
    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/health/live").status_code == 200
        assert client.get("/health/ready").status_code == 200
        caps = client.get("/v1/capabilities", headers=headers).json()
        assert caps["sample_rate"] == 16000
        assert caps["max_stt_samples"] == 352000 and caps["max_stt_bytes"] == 704000
        assert caps["summary_output_max_tokens"] == 1024 and caps["summary_context_max_tokens"] == 8192
        assert caps["input_max_tokens"] + caps["summary_output_max_tokens"] <= caps["summary_context_max_tokens"]
        engine = app.state.summary_engine if role == "summary" else app.state.stt_engine
        engine.ready = False
        assert client.get("/health/live").status_code == 200
        assert client.get("/health/ready").status_code == 503


def test_mock_stt_preserves_absolute_sample_ownership(settings, headers, stt_start):
    stt_start.update(input_start_sample=16000, owned_start_sample=20000, owned_end_sample=30000)
    with TestClient(create_app(settings)) as client:
        caps = client.get("/v1/capabilities", headers=headers).json()
        assert caps["protocol_version"] == 1 and caps["stt_ready"] and caps["summary_ready"]
        assert "mock" in caps["stt_model"]
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * 16000)
            ws.send_json({"type": "end"})
            result = ws.receive_json()
            assert result["job_id"] == "job-1" and result["attempt_generation"] == 1
            assert result["segments"][0]["start_sample"] == 20000
            assert result["segments"][0]["end_sample"] == 30000
            assert result["model_info"]["engine"] == "mock"


def test_silence_is_not_a_fabricated_transcript(settings, headers, stt_start):
    with TestClient(create_app(settings)) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x00\x00" * 16000)
            ws.send_json({"type": "end"})
            assert ws.receive_json()["segments"] == []


def test_legacy_stt_engine_without_raw_output_omits_optional_field(settings, headers, stt_start):
    class LegacyStt(MockStt):
        async def transcribe(self, pcm, request):
            return (await super().transcribe(pcm, request)).segments

    with TestClient(create_app(settings, stt_engine=LegacyStt())) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * 16000)
            ws.send_json({"type": "end"})
            result = ws.receive_json()
            assert result["type"] == "result" and "raw_segments" not in result


def test_raw_stt_output_outside_supplied_audio_is_rejected(settings, headers, stt_start):
    class InvalidRawStt(MockStt):
        async def transcribe(self, pcm, request):
            result = await super().transcribe(pcm, request)
            result.raw_segments[0].end_sample += 1
            return result

    with TestClient(create_app(settings, stt_engine=InvalidRawStt())) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * 16000)
            ws.send_json({"type": "end"})
            assert ws.receive_json()["error"]["code"] == "INVALID_MODEL_OUTPUT"


@pytest.mark.parametrize("audio", [b"\x00", b"\x01\x00" * 16001, b"\x01\x00" * 15999], ids=["odd-byte", "oversized", "short"])
def test_pcm_size_and_alignment_must_match_manifest(settings, headers, stt_start, audio):
    with TestClient(create_app(settings)) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(audio)
            if len(audio) < 32000 and len(audio) % 2 == 0:
                ws.send_json({"type": "end"})
            assert ws.receive_json()["error"]["code"] == "INVALID_REQUEST"


@pytest.mark.parametrize("field,value", [
    ("sample_count", 352001), ("sample_rate", 48000), ("sample_count", True),
    ("owned_end_sample", 9007199254740992), ("owned_start_sample", 16000),
])
def test_stt_rejects_out_of_contract_header(settings, headers, stt_start, field, value):
    stt_start[field] = value
    with TestClient(create_app(settings)) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            assert ws.receive_json()["error"]["code"] == "INVALID_REQUEST"


def test_two_stt_slots_and_duplicate_does_not_release_existing_slot(settings, headers, stt_start):
    app = create_app(settings)
    with TestClient(app) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as first:
            first.send_json(stt_start)
            with client.websocket_connect("/v1/stt", headers=headers) as duplicate:
                duplicate.send_json({**stt_start, "attempt_generation": stt_start["attempt_generation"] + 1})
                assert duplicate.receive_json()["error"]["code"] == "ALREADY_RUNNING"
            with client.websocket_connect("/v1/stt", headers=headers) as second:
                second.send_json({**stt_start, "job_id": "job-2"})
                with client.websocket_connect("/v1/stt", headers=headers) as third:
                    third.send_json({**stt_start, "job_id": "job-3"})
                    assert third.receive_json()["error"]["code"] == "BUSY"
                assert len(app.state.stt_gate.active) == 2


def test_summary_success_is_explicitly_mock(settings, headers, summary_request):
    with TestClient(create_app(settings)) as client:
        response = client.post("/v1/summary", headers=headers, json=summary_request)
        assert response.status_code == 200
        body = response.json()
        assert body["model_info"]["engine"] == "mock"
        assert body["changes"][0]["evidence"] == [{"segment_id": "segment-1", "revision": 1}]
        assert body["changes"][0]["assignee_text"] is None


def test_mock_summary_can_exercise_revision_update_without_duplicate_item(settings, headers, summary_request):
    with TestClient(create_app(settings)) as client:
        first = client.post("/v1/summary", headers=headers, json=summary_request).json()["changes"][0]
        item = {key: value for key, value in first.items() if key not in {"op", "client_key", "item_id"}}
        item.update(id="item-1", revision=1, manual_locked=False, needs_review=True, invalidated=False)
        summary_request["items"] = [item]
        summary_request["prior_segments"] = [summary_request["segments"][0].copy()]
        summary_request["segments"][0].update(revision=2, text="고친 원문으로 모의 요약을 시험합니다.")
        response = client.post("/v1/summary", headers=headers, json=summary_request)
        assert response.status_code == 200
        result = response.json()
        assert result["model_info"]["engine"] == "mock"
        assert len(result["changes"]) == 1
        change = result["changes"][0]
        assert change["op"] == "update" and change["item_id"] == "item-1"
        assert change["evidence"] == [{"segment_id": "segment-1", "revision": 2}]
        assert change["detail"] == summary_request["segments"][0]["text"]


def test_validation_and_error_messages_never_echo_content(settings, headers, summary_request, caplog):
    marker = "CONFIDENTIAL_MUST_NOT_APPEAR_IN_ERRORS"
    summary_request["unexpected"] = marker
    with TestClient(create_app(settings)) as client:
        response = client.post("/v1/summary", headers=headers, json=summary_request)
        assert response.status_code == 400
        assert marker not in response.text
        assert marker not in caplog.text
        assert client.post("/v1/summary", headers=headers, files={"file": ("audio.wav", marker.encode())}).status_code == 400


def test_request_size_limit(settings, headers, summary_request):
    with TestClient(create_app(replace(settings, max_body_bytes=100))) as client:
        response = client.post("/v1/summary", headers=headers, json=summary_request)
        assert response.status_code == 413


async def test_summary_admission_is_global_and_returns_retry_after(settings, headers, summary_request):
    started, release = asyncio.Event(), asyncio.Event()

    class SlowSummary(MockSummary):
        async def summarize(self, request):
            started.set()
            await release.wait()
            return await super().summarize(request)

    app = create_app(settings, summary_engine=SlowSummary())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        active = asyncio.create_task(client.post("/v1/summary", headers=headers, json=summary_request))
        await started.wait()
        duplicate = await client.post("/v1/summary", headers=headers, json=summary_request)
        assert duplicate.status_code == 409
        busy = await client.post("/v1/summary", headers=headers, json={**summary_request, "request_id": "request-2"})
        assert busy.status_code == 429 and busy.headers["retry-after"] == "2"
        release.set()
        assert (await active).status_code == 200
        assert not app.state.summary_gate.active
