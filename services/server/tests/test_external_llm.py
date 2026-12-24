import asyncio
import json
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.contracts import SummaryRequest
from meeting_server.engines import VllmSummary
from meeting_server.errors import ServiceError
from meeting_server.settings import Settings


def remote(settings, **updates):
    return replace(settings, **{
        "mock": False, "role": "summary", "llm_url": "https://llm.example.test/proxy/v1/",
        "llm_key": "external-key", "summary_model": "served-model", **updates,
    })


def completion(content='{"changes":[]}'):
    return {"choices": [{"finish_reason": "stop", "message": {"content": content}}]}


async def engine_with_transport(settings, handler):
    engine = VllmSummary(settings)
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler),
                                    headers={"Authorization": "Bearer " + settings.llm_key})
    await engine.load()
    return engine


def test_external_configuration_from_env_without_local_models(monkeypatch, tmp_path):
    key_file = tmp_path / "llm-key"
    key_file.write_text("external-key\n", encoding="utf-8")
    for name, value in {
        "MEETIVE_API_KEYS": "test-key-not-for-production", "MEETIVE_ROLE": "summary",
        "MEETIVE_MOCK": "0", "MEETIVE_OWN_VLLM": "0", "LLM_BASE_URL": "https://llm.test/v1/",
        "LLM_API_KEY_FILE": str(key_file), "SUMMARY_MODEL_NAME": "served-model",
        "SUMMARY_MODEL_REVISION": "", "SUMMARY_MODEL_PATH": "", "LLM_TOKENIZE": "0",
    }.items():
        monkeypatch.setenv(name, value)
    settings = Settings.from_env()
    assert settings.llm_url == "https://llm.test/v1"
    assert settings.llm_key == "external-key"
    assert settings.summary_model == "served-model"
    assert not settings.own_vllm and not settings.summary_model_path


async def test_external_api_uses_prefixed_url_and_standard_chat_schema(settings, summary_request):
    calls = []

    def handler(request):
        calls.append(str(request.url))
        assert request.headers["authorization"] == "Bearer external-key"
        body = json.loads(request.content)
        assert body["model"] == "served-model" and body["max_tokens"] == 1024
        assert "chat_template_kwargs" not in body
        schema = body["response_format"]["json_schema"]["schema"]
        change = schema["$defs"]["Change"]
        assert set(change["required"]) == set(change["properties"])
        assert not change["additionalProperties"]
        assert "default" not in change["properties"]["item_id"]
        return httpx.Response(200, json=completion())

    engine = await engine_with_transport(remote(settings), handler)
    try:
        result = await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert result.model_info.engine == "openai-compatible/chat-completions"
        assert result.model_info.revision == "unknown"
        assert calls == ["https://llm.example.test/proxy/v1/chat/completions"]
    finally:
        await engine.close()


async def test_external_failure_does_not_disable_retry(settings, summary_request):
    calls = 0

    def handler(request):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ReadTimeout("private upstream detail", request=request)
        return httpx.Response(200, json=completion())

    engine = await engine_with_transport(remote(settings), handler)
    try:
        request = SummaryRequest.model_validate(summary_request)
        with pytest.raises(ServiceError) as failure:
            await engine.summarize(request)
        assert failure.value.code == "SUMMARY_UNAVAILABLE"
        assert "private upstream detail" not in failure.value.message
        assert engine.ready
        assert not (await engine.summarize(request)).changes
    finally:
        await engine.close()


@pytest.mark.parametrize("status,body", [
    (400, {"error": {"code": "context_length_exceeded"}}),
    (413, {"error": "private input"}),
])
async def test_context_limit_requests_client_input_split(settings, summary_request, status, body):
    engine = await engine_with_transport(remote(settings), lambda _: httpx.Response(status, json=body))
    try:
        with pytest.raises(ServiceError) as failure:
            await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert failure.value.code == "INPUT_TOO_LARGE" and failure.value.status == 413
    finally:
        await engine.close()


async def test_optional_remote_vllm_tokenizer_checks_budget(settings, summary_request):
    paths = []

    def handler(request):
        paths.append(request.url.path)
        assert json.loads(request.content)["chat_template_kwargs"] == {"enable_thinking": False}
        return httpx.Response(200, json={"count": 6001})

    engine = await engine_with_transport(remote(settings, llm_tokenize=True), handler)
    try:
        with pytest.raises(ServiceError, match="INPUT_TOO_LARGE"):
            await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert paths == ["/proxy/tokenize"]
    finally:
        await engine.close()


def test_cpu_stack_routes_both_services_without_starting_models(settings, headers, summary_request,
                                                               stt_start, monkeypatch):
    async def forbidden(*_args):
        pytest.fail("CPU deployment must not start local inference")

    monkeypatch.setattr("meeting_server.engines.VllmOwner.start", forbidden)
    monkeypatch.setattr("meeting_server.engines.FasterWhisperStt.load", forbidden)
    app = create_app(remote(settings, role="all", whisper_url="https://whisper.test"))
    summary, stt = app.state.summary_engine, app.state.stt_engine
    asyncio.run(summary.client.aclose())
    asyncio.run(stt.client.aclose())
    summary.client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda _: httpx.Response(200, json=completion())))
    stt.client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda _: httpx.Response(200, json={"text": "회의 시작"})))
    with TestClient(app) as client:
        assert client.get("/health/ready").status_code == 200
        response = client.post("/v1/summary", headers=headers, json=summary_request)
        assert response.status_code == 200
        assert response.json()["model_info"]["model"] == "served-model"
        with client.websocket_connect("/v1/stt", headers=headers) as ws:
            ws.send_json(stt_start)
            ws.send_bytes(b"\x01\x00" * stt_start["sample_count"])
            ws.send_json({"type": "end"})
            assert ws.receive_json()["segments"][0]["text"] == "회의 시작"


@pytest.mark.parametrize("updates", [
    {"own_vllm": True}, {"llm_url": "ftp://llm.test"},
    {"llm_url": "https://user:pass@llm.test"}, {"llm_url": "https://llm.test?key=secret"},
])
def test_invalid_or_conflicting_remote_configuration(settings, updates):
    with pytest.raises(ValueError):
        remote(settings, **updates)


def test_token_defaults_when_env_is_missing_or_blank(monkeypatch):
    monkeypatch.setenv("MEETIVE_MOCK", "1")
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    monkeypatch.delenv("LLM_MAX_TOKENS", raising=False)
    monkeypatch.setenv("LLM_MAX_INPUT_TOKENS", "")
    monkeypatch.setenv("LLM_CONTEXT_TOKENS", " ")
    config = Settings.from_env()
    assert (config.input_max_tokens, config.summary_max_tokens, config.summary_context_tokens) == (6000, 1024, 8192)


@pytest.mark.parametrize(("name", "value"), [
    ("LLM_MAX_TOKENS", "0"),
    ("LLM_MAX_TOKENS", "1.5"),
    ("LLM_MAX_INPUT_TOKENS", "-1"),
    ("LLM_CONTEXT_TOKENS", "many"),
    ("LLM_MAX_TOKENS", "4096"),
])
def test_invalid_token_budget_rejected_at_startup(monkeypatch, name, value):
    monkeypatch.setenv("MEETIVE_MOCK", "1")
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    for key in ("LLM_MAX_TOKENS", "LLM_MAX_INPUT_TOKENS", "LLM_CONTEXT_TOKENS"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match=name):
        Settings.from_env()


async def test_token_budget_applies_to_capabilities_tokenizer_and_generation(monkeypatch, headers, summary_request):
    for name, value in {
        "MEETIVE_ROLE": "summary", "MEETIVE_API_KEYS": "test-key-not-for-production",
        "LLM_BASE_URL": "https://llm.test", "LLM_TOKENIZE": "1", "LLM_MAX_TOKENS": "4096",
        "LLM_MAX_INPUT_TOKENS": "12288", "LLM_CONTEXT_TOKENS": "16384",
    }.items():
        monkeypatch.setenv(name, value)
    settings = Settings.from_env()
    count = 12288
    sent = []

    def handler(request):
        if request.url.path == "/tokenize":
            return httpx.Response(200, json={"count": count})
        sent.append(json.loads(request.content)["max_tokens"])
        return httpx.Response(200, json=completion())

    engine = await engine_with_transport(settings, handler)
    app = create_app(settings, summary_engine=engine)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test",
                                     headers=headers) as client:
            caps = (await client.get("/v1/capabilities")).json()
            assert caps["input_max_tokens"] == 12288
            assert caps["summary_output_max_tokens"] == 4096
            assert caps["summary_context_max_tokens"] == 16384
            assert (await client.post("/v1/summary", json=summary_request)).status_code == 200
            count += 1
            response = await client.post("/v1/summary", json=summary_request)
            assert response.status_code == 413 and "12,288" in response.json()["error"]["message"]
            assert sent == [4096]
    finally:
        await engine.close()


@pytest.mark.parametrize(("name", "value"), [
    ("REALTIME_MAX_SESSIONS", "0"), ("REALTIME_MAX_SESSIONS", "65"),
    ("WHISPER_FALLBACK_TIMEOUT", "4"), ("WHISPER_FALLBACK_TIMEOUT", "86"),
    ("WHISPER_FALLBACK_TIMEOUT", "1.5"),
])
def test_invalid_stt_limits_rejected_at_startup(monkeypatch, name, value):
    monkeypatch.setenv("MEETIVE_MOCK", "1")
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match=name):
        Settings.from_env()


def test_stt_limits_from_env(monkeypatch):
    monkeypatch.setenv("MEETIVE_MOCK", "1")
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    monkeypatch.delenv("REALTIME_MAX_SESSIONS", raising=False)
    monkeypatch.setenv("WHISPER_FALLBACK_TIMEOUT", "")
    config = Settings.from_env()
    assert (config.realtime_max_sessions, config.whisper_fallback_timeout) == (2, 30)
    monkeypatch.setenv("REALTIME_MAX_SESSIONS", "8")
    monkeypatch.setenv("WHISPER_FALLBACK_TIMEOUT", "60")
    config = Settings.from_env()
    assert (config.realtime_max_sessions, config.whisper_fallback_timeout) == (8, 60)


def test_stt_endpoint_required_without_local_model(monkeypatch):
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    monkeypatch.setenv("LLM_BASE_URL", "https://llm.test")
    for name in ("WHISPER_BASE_URL", "REALTIME_MODEL", "STT_MODEL_PATH", "MEETIVE_MOCK"):
        monkeypatch.delenv(name, raising=False)
    # A revision alone used to pass validation and then exit silently at model load.
    monkeypatch.setenv("STT_MODEL_REVISION", "abc123")
    with pytest.raises(ValueError, match="WHISPER_BASE_URL or REALTIME_MODEL"):
        Settings.from_env()
