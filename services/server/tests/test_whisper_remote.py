import asyncio
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.contracts import SttStart
from meeting_server.errors import ServiceError
from meeting_server.whisper_remote import RemoteWhisperStt, mapped_output, trimmed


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
        assert not output.segments[0].needs_review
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


async def test_rejected_temperature_retries_minimal_json_and_remembers(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        if len(requests) == 1:
            return httpx.Response(400, json={"error": {"param": "temperature"}})
        return httpx.Response(200, json={"text": "발언"})

    engine = RemoteWhisperStt(remote_settings(settings))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    request = SttStart.model_validate({**stt_start, "owned_start_sample": 8000, "glossary": ["Meetive"]})
    try:
        for _ in range(2):
            result = await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, request)
            assert result.segments[0].start_sample == 8000
            assert not result.segments[0].needs_review
    finally:
        await engine.close()
    assert len(requests) == 3
    for req in requests[1:]:
        assert b"temperature" not in req.content and b"timestamp_granularities" not in req.content
        assert b"prompt" not in req.content and b"verbose_json" not in req.content
        assert b"\x00" * 16000 not in req.content


def form(req) -> bytes:
    return req.content.split(b'name="file"')[0]


async def engine_with(settings, handler):
    engine = RemoteWhisperStt(remote_settings(settings))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return engine


def context_request(stt_start):
    # 0.5 s of neighbouring audio before the owned range.
    return SttStart.model_validate({**stt_start, "owned_start_sample": 8000, "glossary": ["Meetive"]})


@pytest.mark.parametrize("before,after", [(8000, 0), (0, 8000), (8000, 8000)])
def test_text_only_result_is_flagged_only_with_neighbouring_audio(stt_start, before, after):
    request = SttStart.model_validate({**stt_start, "owned_start_sample": before,
                                       "owned_end_sample": 32000 - after, "sample_count": 32000})
    _, alone = trimmed(bytes(64000), request)
    for target, flagged in ((request, True), (alone, False)):
        output = mapped_output({"text": "발언"}, target)
        assert [s.needs_review for s in output.segments + output.raw_segments] == [flagged] * 2
        assert (output.segments[0].start_sample, output.segments[0].end_sample) == (before, 32000 - after)


async def test_format_rejection_keeps_glossary_and_trims(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        if b"verbose_json" in req.content:
            return httpx.Response(400, json={"error": {"message": "response_format 'verbose_json' is not compatible"}})
        return httpx.Response(200, json={"text": "발언"})

    engine = await engine_with(settings, handler)
    try:
        for _ in range(2):
            result = await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, context_request(stt_start))
            assert result.segments[0].start_sample == 8000
    finally:
        await engine.close()
    assert len(requests) == 3
    for req in requests[1:]:
        assert b"Meetive" in form(req) and b'name="temperature"' in form(req)
        assert b"verbose_json" not in req.content and b"\x00" * 16000 not in req.content


async def test_long_glossary_is_dropped_only_for_that_request(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        if len(requests) == 1:
            return httpx.Response(400, json={"error": {
                "message": "The decoder prompt (length 470) is longer than the maximum model length of 448"}})
        return httpx.Response(200, json={"text": "발언", "segments": [{"start": 0.5, "end": 1.0, "text": "발언"}]})

    engine = await engine_with(settings, handler)
    try:
        for _ in range(2):
            result = await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, context_request(stt_start))
            assert not result.segments[0].needs_review
    finally:
        await engine.close()
    assert [b"Meetive" in form(req) for req in requests] == [True, False, True]
    assert all(b"verbose_json" in req.content for req in requests)


async def test_unsupported_prompt_stays_off(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        if b"Meetive" in form(req):
            return httpx.Response(422, json={"detail": [{"loc": ["body", "prompt"], "msg": "extra fields not permitted"}]})
        return httpx.Response(200, json={"text": "발언", "segments": [{"start": 0.5, "end": 1.0, "text": "발언"}]})

    engine = await engine_with(settings, handler)
    try:
        for _ in range(2):
            await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, context_request(stt_start))
    finally:
        await engine.close()
    assert len(requests) == 3 and b"verbose_json" in requests[2].content


async def test_ignored_verbose_json_never_keeps_neighbouring_audio(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        return httpx.Response(200, json={"text": "이전 발언 포함" if len(requests) == 1 else "발언"})

    engine = await engine_with(settings, handler)
    try:
        for _ in range(2):
            result = await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, context_request(stt_start))
            assert [s.text for s in result.segments] == ["발언"]
            assert result.segments[0].start_sample == 8000 and not result.segments[0].needs_review
    finally:
        await engine.close()
    assert len(requests) == 3
    assert b"\x00" * 16000 in requests[0].content
    for req in requests[1:]:
        assert b"verbose_json" not in req.content and b"\x00" * 16000 not in req.content


async def test_explicit_json_format_sends_minimal_fields(settings, stt_start):
    requests = []

    def handler(req):
        requests.append(req)
        return httpx.Response(200, json={"text": "발언"})

    engine = RemoteWhisperStt(replace(remote_settings(settings), whisper_format="json"))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        await engine.transcribe(bytes(16000) + b"\x01\x00" * 8000, context_request(stt_start))
    finally:
        await engine.close()
    fields = form(requests[0])
    assert len(requests) == 1 and b"verbose_json" not in fields
    assert b"temperature" not in fields and b"prompt" not in fields


async def test_short_tail_is_padded_with_silence_not_neighbouring_audio(settings, stt_start):
    sizes = []

    def handler(req):
        wav = req.content.split(b"RIFF", 1)[1]
        samples = int.from_bytes(wav[36:40], "little") // 2
        sizes.append(samples)
        if samples < 1600:
            return httpx.Response(400, json={"error": {"code": "audio_too_short"}})
        return httpx.Response(200, json={"text": "네"})

    engine = RemoteWhisperStt(replace(remote_settings(settings), whisper_format="json"))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    # A 640-sample tail after a stop, with 1 s of preceding context.
    request = SttStart.model_validate({**stt_start, "owned_start_sample": 16000, "owned_end_sample": 16640,
                                       "sample_count": 16640})
    try:
        result = await engine.transcribe(b"\x07\x00" * 16000 + b"\x01\x00" * 640, request)
    finally:
        await engine.close()
    assert sizes == [8000]
    assert (result.segments[0].start_sample, result.segments[0].end_sample) == (16000, 16640)
