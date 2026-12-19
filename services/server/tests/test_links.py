import json
import re
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from meeting_server.app import backend_request_json, create_app
from meeting_server.contracts import (
    Change, ModelInfo, ModelOutput, SummaryRequest, SummaryResult, resolve_links, validate_changes,
)
from meeting_server.engines import SYSTEM_PROMPT, VllmSummary
from test_engines import llm_with_transport

EVIDENCE = [{"segment_id": "segment-1", "revision": 1}]
STATES = {"topic": "active", "proposal": "proposed", "decision": "decided", "action": "assigned",
          "question": "open", "hold": "on_hold"}


def add(key, kind, **links):
    return Change.model_validate({
        "op": "add", "client_key": key, "kind": kind, "state": STATES[kind], "title": key, "detail": "",
        "evidence": EVIDENCE, **links,
    })


def item(item_id, kind, **links):
    return {"id": item_id, "revision": 1, "kind": kind, "state": STATES[kind], "title": item_id,
            "detail": "", "evidence": EVIDENCE, **links}


def test_old_and_new_requests_validate(summary_request):
    summary_request["items"] = [item("old-topic", "topic")]
    assert SummaryRequest.model_validate(summary_request).items[0].derived_from_item_ids == []
    summary_request["items"].append(item("p-1", "proposal", topic_item_id="old-topic", derived_from_item_ids=[]))
    assert SummaryRequest.model_validate(summary_request).items[1].topic_item_id == "old-topic"


def test_same_response_references_resolve_and_bad_ones_are_dropped(summary_request):
    summary_request["items"] = [item("old-topic", "topic"), item("old-decision", "decision")]
    request = SummaryRequest.model_validate(summary_request)
    output = ModelOutput(changes=[
        # Forward reference: the topic is added after the proposal.
        add("p", "proposal", topic_item_id="t"),
        add("t", "topic", topic_item_id="old-topic"),
        add("d", "decision", topic_item_id="t", derived_from_item_ids=["p", "missing", "d"]),
        add("a", "action", topic_item_id="p", derived_from_item_ids=["d", "old-topic", "old-decision"]),
    ])
    validate_changes(output, request)
    changes = resolve_links(output, request).changes
    assert changes[0].topic_item_id == "t"
    assert changes[1].topic_item_id is None  # a topic never belongs to a topic
    assert changes[2].derived_from_item_ids == ["p"]  # unknown and self dropped
    assert changes[3].topic_item_id is None  # target is not a topic
    assert changes[3].derived_from_item_ids == ["d", "old-decision"]  # a topic is not a source
    with pytest.raises(ValueError):  # more than three never reaches resolution
        add("x", "action", derived_from_item_ids=["d", "p", "old-decision", "a"])


def test_ambiguous_and_cyclic_references_are_dropped(summary_request):
    summary_request["items"] = [
        item("d-1", "decision", derived_from_item_ids=["d-2"]),
        item("d-2", "decision"),
        item("p-1", "proposal"),
    ]
    request = SummaryRequest.model_validate(summary_request)
    output = ModelOutput(changes=[
        Change.model_validate({
            "op": "update", "item_id": "d-2", "kind": "decision", "state": "decided", "title": "d-2",
            "detail": "", "evidence": EVIDENCE, "derived_from_item_ids": ["d-1"]}),
        add("p-1", "proposal"),  # client_key equal to an input id
        add("d-new", "decision", derived_from_item_ids=["p-1"]),
    ])
    changes = resolve_links(output, request).changes
    assert changes[0].derived_from_item_ids == []  # d-1 already derives from d-2
    assert changes[2].derived_from_item_ids == []


def test_schema_and_prompt_describe_links():
    schema = ModelOutput.model_json_schema()
    change_schema = schema["$defs"]["Change"]["properties"]
    assert "topic_item_id" in change_schema
    assert change_schema["derived_from_item_ids"]["maxItems"] == 3
    assert "topic_item_id" in SYSTEM_PROMPT and "derived_from_item_ids" in SYSTEM_PROMPT


def test_prompt_matches_desktop_app_copy():
    source = Path(__file__).resolve().parents[3] / "src" / "inference" / "summary-prompt.ts"
    if not source.is_file():
        pytest.skip("desktop app source is not part of this checkout")
    match = re.search(r"SUMMARY_SYSTEM_PROMPT = `(.*?)`;", source.read_text(encoding="utf-8"), re.S)
    assert match and match.group(1) == SYSTEM_PROMPT


class LinkedSummary:
    ready = True
    info = ModelInfo(engine="fixture", model="fixture", revision="1")

    async def summarize(self, request):
        output = ModelOutput(changes=[add("t", "topic"), add("p", "proposal", topic_item_id="t")])
        return SummaryResult(changes=resolve_links(output, request).changes, model_info=self.info)


def test_links_are_returned_only_to_clients_that_ask(settings, headers, summary_request):
    with TestClient(create_app(settings, summary_engine=LinkedSummary())) as client:
        legacy = client.post("/v1/summary", headers=headers, json=summary_request)
        assert legacy.status_code == 200
        assert all("topic_item_id" not in c and "derived_from_item_ids" not in c for c in legacy.json()["changes"])
        current = client.post("/v1/summary", json=summary_request,
                              headers={**headers, "X-Meetive-Features": "summary-links"})
        assert current.status_code == 200
        assert current.json()["changes"][1]["topic_item_id"] == "t"
        assert current.json()["changes"][1]["derived_from_item_ids"] == []


def test_gateway_never_forwards_item_links_to_backends(summary_request):
    summary_request["items"] = [item("p-1", "proposal", derived_from_item_ids=[])]
    forwarded = backend_request_json(SummaryRequest.model_validate(summary_request))
    assert set(forwarded["items"][0]) & {"topic_item_id", "derived_from_item_ids"} == set()


async def test_llm_links_are_sanitized_not_rejected(settings, summary_request):
    content = json.dumps({"changes": [
        json.loads(add("t", "topic").model_dump_json()),
        json.loads(add("d", "decision", topic_item_id="t", derived_from_item_ids=["nope"]).model_dump_json()),
    ]})

    def handler(request):
        if request.url.path == "/tokenize":
            return httpx.Response(200, json={"count": 1000})
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": content}}]})

    engine: VllmSummary = await llm_with_transport(settings, handler)
    try:
        result = await engine.summarize(SummaryRequest.model_validate(summary_request))
        assert result.changes[1].topic_item_id == "t"
        assert result.changes[1].derived_from_item_ids == []
    finally:
        await engine.close()
