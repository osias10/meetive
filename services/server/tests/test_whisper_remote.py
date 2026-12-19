import asyncio
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.contracts import SttStart
from meeting_server.errors import ServiceError
from meeting_server.whisper_remote import RemoteWhisperStt


def remote_settings(settings):
    return replace(settings, mock=False, role="stt", whisper_url="https://whisper.example.test/v1",
                   whisper_key="private-whisper-key", stt_model_name="large-v3-turbo",
                   stt_revision="")


async def test_remote_whisper_posts_wav_and_maps_owned_segments(settings, stt_start):
    observed = []

    def handler(request):
        observed.append(request)
        return httpx.Response(200, json={"text": "이전 경계 소유 다음", "segments": [
            {"start": 0.0, "end": 0.2, "text": "이전"},
            {"start": 0.2, "end": 0.6, "text": " 경계 소유"},
            {"start": 0.8, "end": 1.0, "text": " 다음"},
        ]})

    engine = RemoteWhisperStt(remote_settings(settings))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        request = SttStart.model_validate({**stt_start, "input_start_sample": 16000,
                                          "owned_start_sample": 20000, "owned_end_sample": 28000,
                                          "glossary": ["Meetive"]})
        result = await engine.transcribe(b"\xff\x7f" * 16000, request)
    finally:
        await engine.close()
    assert len(observed) == 1
    sent = observed[0]
    assert str(sent.url) == "https://whisper.example.test/v1/audio/transcriptions"
    assert sent.headers["authorization"] == "Bearer private-whisper-key"
    assert b"RIFF" in sent.content and b"WAVE" in sent.content
    assert b"large-v3-turbo" in sent.content and b"Meetive" in sent.content
    assert [(s.start_sample, s.end_sample, s.text) for s in result.segments] == [
        (20000, 25600, "경계 소유")]
    assert result.segments[0].needs_review
    assert len(result.raw_segments) == 3


async def test_remote_whisper_plain_json_fallback_and_upstream_failure(settings, stt_start):
    formats = []

    def handler(request):
        if b"verbose_json" in request.content:
            formats.append("verbose_json")
            return httpx.Response(400, json={"error": {"message": "response_format unsupported"}})
        formats.append("json")
        return httpx.Response(200, json={"text": "회의를 시작합니다."})

    engine = RemoteWhisperStt(remote_settings(settings))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    request = SttStart.model_validate(stt_start)
    try:
        output = await engine.transcribe(b"\x01\x00" * request.sample_count, request)
        assert formats == ["verbose_json", "json"]
        assert output.segments[0].needs_review
        assert output.segments[0].text == "회의를 시작합니다."
    finally:
        await engine.close()

    failed = RemoteWhisperStt(remote_settings(settings))
    await failed.client.aclose()
    failed.client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda _request: httpx.Response(401, json={"error": "private upstream detail"})))
    try:
        with pytest.raises(ServiceError) as error:
            await failed.transcribe(b"\x01\x00" * request.sample_count, request)
        assert error.value.code == "STT_UNAVAILABLE"
        assert "private upstream detail" not in error.value.message
    finally:
        await failed.close()


async def test_stt_role_selects_remote_whisper(settings):
    app = create_app(remote_settings(settings))
    try:
        assert isinstance(app.state.stt_engine, RemoteWhisperStt)
        assert app.state.stt_engine.info.revision == "unknown"
    finally:
        await app.state.stt_engine.close()


def test_websocket_stt_uses_configured_whisper(settings, stt_start, headers):
    app = create_app(remote_settings(settings))
    engine = app.state.stt_engine
    asyncio.run(engine.client.aclose())
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda _request: httpx.Response(200, json={"text": "회의 시작", "segments": [
            {"start": 0.1, "end": 0.5, "text": "회의 시작"}]})))
    with TestClient(app) as client:
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * stt_start["sample_count"])
            ws.send_json({"type": "end"})
            result = ws.receive_json()
    assert result["type"] == "result"
    assert result["segments"][0]["start_sample"] == 1600
    assert result["segments"][0]["text"] == "회의 시작"
    assert result["model_info"]["engine"] == "openai-compatible/audio-transcriptions"


@pytest.mark.parametrize("url", ["ftp://example.test", "https://user:pass@example.test",
                                  "https://example.test/?key=secret", "https://example.test/v1/audio/transcriptions"])
def test_invalid_remote_url_rejected(settings, url):
    with pytest.raises(ValueError):
        replace(settings, whisper_url=url)
