import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest

from meeting_server.admission import Inflight
from meeting_server.contracts import Change, Evidence, ModelOutput, SttStart, SummaryRequest, validate_changes
from meeting_server.engines import FasterWhisperStt, VllmOwner, VllmSummary
from meeting_server.errors import ServiceError


def change(**updates):
    return Change.model_validate({
        "op": "add", "client_key": "new-1", "kind": "topic", "state": "active",
        "title": "오류 확인", "detail": "오류를 다시 확인하기로 제안함", "assignee_text": None,
        "due_text": None, "due_at": None, "evidence": [{"segment_id": "segment-1", "revision": 1}], **updates,
    })


@pytest.mark.parametrize("evidence", [
    [{"segment_id": "another-meeting-segment", "revision": 1}],
    [{"segment_id": "segment-1", "revision": 2}],
])
def test_summary_refuses_fabricated_or_stale_evidence(summary_request, evidence):
    with pytest.raises(ValueError):
        validate_changes(ModelOutput(changes=[change(evidence=evidence)]), SummaryRequest.model_validate(summary_request))


def test_manual_locks_and_missing_original_evidence_are_enforced(summary_request):
    item = change().model_dump(exclude={"op", "client_key", "item_id"})
    item.update(id="item-1", revision=1, manual_locked=True, needs_review=False, invalidated=False)
    summary_request["items"] = [item]
    output = ModelOutput(changes=[change(op="update", item_id="item-1", client_key=None)])
    with pytest.raises(ValueError):
        validate_changes(output, SummaryRequest.model_validate(summary_request))
    item["manual_locked"] = False
    item["evidence"] = [{"segment_id": "original-not-in-input", "revision": 1}]
    with pytest.raises(ValueError):
        validate_changes(output, SummaryRequest.model_validate(summary_request))


def test_old_revision_context_allows_correction_but_not_stale_output_evidence(summary_request):
    original = summary_request["segments"][0].copy()
    item = change().model_dump(exclude={"op", "client_key", "item_id"})
    item.update(id="item-1", revision=1, manual_locked=False, needs_review=False, invalidated=False)
    summary_request["items"] = [item]
    summary_request["prior_segments"] = [original]
    summary_request["segments"][0].update(revision=2, text="오류가 아니므로 기존 제안을 취소합니다.")
    request = SummaryRequest.model_validate(summary_request)
    output = ModelOutput(changes=[change(op="update", item_id="item-1", client_key=None,
        evidence=[{"segment_id": "segment-1", "revision": 2}])])
    validate_changes(output, request)
    with pytest.raises(ValueError):
        validate_changes(ModelOutput(changes=[change()]), request)
    summary_request["prior_segments"].append(original.copy())
    with pytest.raises(ValueError):
        SummaryRequest.model_validate(summary_request)


async def test_cancelled_caller_does_not_release_running_gpu_slot():
    gate = Inflight(1)
    release = asyncio.Event()
    gate.acquire("first")
    task = gate.execute("first", release.wait)

    async def caller():
        await asyncio.shield(task)

    caller_task = asyncio.create_task(caller())
    await asyncio.sleep(0)
    caller_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await caller_task
    with pytest.raises(ServiceError) as failure:
        gate.acquire("second")
    assert failure.value.status == 429
    release.set()
    await task
    gate.acquire("second")
    gate.release("second")


async def test_word_midpoint_ownership_and_absolute_timestamps(settings, stt_start):
    engine = FasterWhisperStt(settings)
    engine.ready = True
    observed = {}

    class FakeModel:
        def transcribe(self, audio, **kwargs):
            observed.update(kwargs)
            observed["audio"] = audio
            words = [
                SimpleNamespace(start=0.0, end=0.2, word="이전"),
                SimpleNamespace(start=0.2, end=0.4, word=" 경계"),
                SimpleNamespace(start=0.4, end=0.7, word=" 소유"),
                SimpleNamespace(start=0.8, end=1.0, word=" 다음"),
            ]
            return iter([SimpleNamespace(words=words, start=-0.2, end=1.2,
                                         text=" 이전 경계 소유 다음 ")]), None

    engine.model = FakeModel()
    request = SttStart.model_validate({**stt_start, "input_start_sample": 16000,
                                      "owned_start_sample": 20000, "owned_end_sample": 28000})
    output = await engine.transcribe(b"\xff\x7f" * 16000, request)
    segments = output.segments
    assert len(segments) == 1 and segments[0].text == "경계 소유"
    assert segments[0].start_sample == 20000 and segments[0].end_sample == 27200
    assert segments[0].needs_review and segments[0].timing_precision_ms == 20
    assert len(output.raw_segments) == 1
    raw = output.raw_segments[0]
    assert raw.text == " 이전 경계 소유 다음 "
    assert raw.start_sample == request.input_start_sample
    assert raw.end_sample == request.input_start_sample + request.sample_count
    assert raw.needs_review
    assert observed["word_timestamps"] and observed["language"] == "ko"
    assert observed["audio"].shape == (16000,)
    assert observed["audio"][0] < 1.0


async def llm_with_transport(settings, handler):
    engine = VllmSummary(replace(settings, summary_revision="test-model-revision"))
    await engine.client.aclose()
    engine.client = httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="http://vllm")
    engine.ready = True
    return engine


async def test_token_budget_uses_actual_chat_tokenizer_before_generation(settings, summary_request):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={"count": 6001})

    engine = await llm_with_transport(settings, handler)
    try:
        with pytest.raises(ServiceError) as failure:
            await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert failure.value.code == "INPUT_TOO_LARGE"
        assert calls == ["/tokenize"]
    finally:
        await engine.close()


@pytest.mark.parametrize("finish,content,expected", [
    ("length", '{"changes":[]}', "SUMMARY_TRUNCATED"),
    ("stop", '{"changes":[}', "INVALID_MODEL_OUTPUT"),
    ("stop", '{"changes":[],"extra":"private"}', "INVALID_MODEL_OUTPUT"),
])
async def test_truncated_or_invalid_model_output_is_never_accepted(settings, summary_request, finish, content, expected):
    def handler(request):
        if request.url.path == "/tokenize":
            return httpx.Response(200, json={"count": 1000})
        return httpx.Response(200, json={"choices": [{"finish_reason": finish, "message": {"content": content}}]})

    engine = await llm_with_transport(settings, handler)
    try:
        with pytest.raises(ServiceError) as failure:
            await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert failure.value.code == expected
        assert "private" not in failure.value.message
    finally:
        await engine.close()


async def test_valid_llm_output_preserves_evidence(settings, summary_request):
    content = ModelOutput(changes=[change()]).model_dump_json()

    def handler(request):
        body = json.loads(request.content)
        assert body["chat_template_kwargs"] == {"enable_thinking": False}
        if request.url.path == "/tokenize":
            return httpx.Response(200, json={"count": 1000})
        assert body["max_tokens"] == 1024
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": content}}]})

    engine = await llm_with_transport(settings, handler)
    try:
        result = await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert result.changes[0].evidence == [Evidence(segment_id="segment-1", revision=1)]
        assert result.model_info.engine == "vllm"
    finally:
        await engine.close()


async def test_real_vllm_owner_refuses_non_container_process(settings, monkeypatch):
    monkeypatch.setattr("meeting_server.engines.os.getpid", lambda: 4321)
    with pytest.raises(RuntimeError, match="container PID 1"):
        await VllmOwner(settings).start()


async def test_vllm_transport_failure_requests_whole_container_restart(settings, summary_request):
    class RestartRequested(Exception):
        pass

    class Owner:
        def alive(self):
            return True

        def abort_container(self):
            raise RestartRequested()

        async def stop(self):
            pass

    def transport(request):
        raise httpx.ReadTimeout("private input must not be logged", request=request)

    engine = await llm_with_transport(settings, transport)
    engine.owner = Owner()
    try:
        with pytest.raises(RestartRequested):
            await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert not engine.ready
    finally:
        await engine.close()
