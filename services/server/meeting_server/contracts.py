from datetime import date, datetime
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, model_validator

MAX_SAFE_INTEGER = 9_007_199_254_740_991
SAMPLE_RATE = 16000
MAX_SAMPLES = 22 * SAMPLE_RATE
Sample = Annotated[int, Field(ge=0, le=MAX_SAFE_INTEGER)]
Identifier = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.:-]+$")]
Glossary = Annotated[list[Annotated[str, Field(min_length=1, max_length=100)]], Field(max_length=100)]
MAX_DERIVED_LINKS = 3
LINK_FIELDS = ("topic_item_id", "derived_from_item_ids")


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ModelInfo(Contract):
    engine: str
    model: str
    revision: str


class SttStart(Contract):
    type: Literal["start"]
    job_id: Identifier
    attempt_generation: Annotated[int, Field(ge=0, le=MAX_SAFE_INTEGER)]
    stream_id: Identifier
    purpose: Literal["preview", "final"]
    sample_rate: Literal[16000]
    input_start_sample: Sample
    owned_start_sample: Sample
    owned_end_sample: Sample
    sample_count: Annotated[int, Field(ge=1, le=MAX_SAMPLES)]
    language: Literal["ko"]
    glossary: Glossary = Field(default_factory=list)

    @model_validator(mode="after")
    def check_range(self):
        end = self.input_start_sample + self.sample_count
        if not (self.input_start_sample <= self.owned_start_sample < self.owned_end_sample <= end <= MAX_SAFE_INTEGER):
            raise ValueError("Invalid ownership range")
        return self


class SttSegment(Contract):
    start_sample: Sample
    end_sample: Sample
    text: Annotated[str, Field(min_length=1, max_length=4000)]
    timing_precision_ms: Annotated[int, Field(ge=1, le=1000)]
    needs_review: bool = False

    @model_validator(mode="after")
    def ordered(self):
        if self.end_sample <= self.start_sample:
            raise ValueError("Empty segment")
        return self


class SttResult(Contract):
    type: Literal["result"] = "result"
    job_id: Identifier
    attempt_generation: Annotated[int, Field(ge=0, le=MAX_SAFE_INTEGER)]
    segments: Annotated[list[SttSegment], Field(max_length=1000)]
    raw_segments: Annotated[list[SttSegment], Field(max_length=1000)] | None = None
    model_info: ModelInfo


class Evidence(Contract):
    segment_id: Identifier
    revision: Annotated[int, Field(ge=1, le=MAX_SAFE_INTEGER)]


class SummarySegment(Contract):
    id: Identifier
    revision: Annotated[int, Field(ge=1, le=MAX_SAFE_INTEGER)]
    text: Annotated[str, Field(min_length=1, max_length=8000)]
    start_sample: Sample
    end_sample: Sample

    @model_validator(mode="after")
    def ordered(self):
        if self.end_sample <= self.start_sample:
            raise ValueError("Empty segment")
        return self


Kind = Literal["topic", "proposal", "decision", "action", "question", "hold"]
STATES = {
    "topic": {"active", "resolved"},
    "proposal": {"proposed", "accepted", "rejected", "withdrawn"},
    "decision": {"decided", "superseded", "cancelled"},
    "action": {"proposed", "assigned", "completed", "cancelled"},
    "question": {"open", "resolved"},
    "hold": {"on_hold", "resumed", "cancelled"},
}


class ItemContent(Contract):
    kind: Kind
    state: Annotated[str, Field(min_length=1, max_length=32)]
    title: Annotated[str, Field(min_length=1, max_length=200)]
    detail: Annotated[str, Field(max_length=2000)]
    assignee_text: Annotated[str, Field(max_length=200)] | None = None
    due_text: Annotated[str, Field(max_length=200)] | None = None
    due_at: Annotated[str, Field(max_length=50)] | None = None
    evidence: Annotated[list[Evidence], Field(min_length=1, max_length=100)]
    supersedes_item_id: Identifier | None = None
    # Optional item links. In a Change they name an input item id or the client_key
    # of an add in the same response; resolve_links drops anything unusable.
    topic_item_id: Identifier | None = None
    derived_from_item_ids: Annotated[list[Identifier], Field(max_length=MAX_DERIVED_LINKS)] = Field(
        default_factory=list)

    @model_validator(mode="after")
    def valid_state(self):
        if self.state not in STATES[self.kind]:
            raise ValueError("Invalid item state")
        if self.due_at is not None:
            parsed = datetime.fromisoformat(self.due_at.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                raise ValueError("due_at requires timezone")
        return self


class SummaryItem(ItemContent):
    id: Identifier
    revision: Annotated[int, Field(ge=1, le=MAX_SAFE_INTEGER)]
    manual_locked: bool = False
    needs_review: bool = False
    invalidated: bool = False


class SummaryRequest(Contract):
    request_id: Identifier
    mode: Literal["live", "final"]
    segments: Annotated[list[SummarySegment], Field(min_length=1, max_length=500)]
    prior_segments: Annotated[list[SummarySegment], Field(max_length=500)] = Field(default_factory=list)
    items: Annotated[list[SummaryItem], Field(max_length=100)] = Field(default_factory=list)
    meeting_date: Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
    timezone: Annotated[str, Field(min_length=1, max_length=100)]
    glossary: Glossary = Field(default_factory=list)

    @model_validator(mode="after")
    def unique_ids(self):
        date.fromisoformat(self.meeting_date)
        try:
            ZoneInfo(self.timezone)
        except ZoneInfoNotFoundError:
            raise ValueError("Unknown timezone") from None
        if len({s.id for s in self.segments}) != len(self.segments):
            raise ValueError("Duplicate segment")
        prior_keys = {(s.id, s.revision) for s in self.prior_segments}
        if len(prior_keys) != len(self.prior_segments):
            raise ValueError("Duplicate historical revision")
        current = {s.id: s.revision for s in self.segments}
        if any(s.id in current and s.revision >= current[s.id] for s in self.prior_segments):
            raise ValueError("Historical revision must precede current revision")
        if len({i.id for i in self.items}) != len(self.items):
            raise ValueError("Duplicate item")
        return self


class Change(ItemContent):
    op: Literal["add", "update", "invalidate"]
    client_key: Identifier | None = None
    item_id: Identifier | None = None

    @model_validator(mode="after")
    def identity(self):
        if self.op == "add":
            if self.client_key is None or self.item_id is not None:
                raise ValueError("Add requires client_key, no item_id")
        elif self.item_id is None or self.client_key is not None:
            raise ValueError("Existing change requires item_id, no client_key")
        return self


class ModelOutput(Contract):
    changes: Annotated[list[Change], Field(max_length=12)]


class SummaryResult(ModelOutput):
    model_info: ModelInfo


def validate_changes(output: ModelOutput, request: SummaryRequest) -> None:
    evidence = {(segment.id, segment.revision) for segment in request.segments}
    historical_evidence = evidence | {(segment.id, segment.revision) for segment in request.prior_segments}
    items = {item.id: item for item in request.items}
    touched: set[str] = set()
    new_keys: set[str] = set()
    for change in output.changes:
        if any((ref.segment_id, ref.revision) not in evidence for ref in change.evidence):
            raise ValueError("Evidence absent from input")
        if change.op == "add":
            if change.client_key in new_keys:
                raise ValueError("Duplicate client_key")
            new_keys.add(change.client_key)
        else:
            item = items.get(change.item_id)
            if item is None or item.manual_locked or item.id in touched or item.kind != change.kind:
                raise ValueError("Invalid target")
            # Existing evidence must be present too, so the model cannot revise an
            # old conclusion without reading the original source supplied by PC.
            if any((ref.segment_id, ref.revision) not in historical_evidence for ref in item.evidence):
                raise ValueError("Missing original evidence")
            touched.add(item.id)
        if change.supersedes_item_id is not None:
            old = items.get(change.supersedes_item_id)
            if old is None or old.manual_locked or old.id == change.item_id:
                raise ValueError("Invalid superseded item")
            if any((ref.segment_id, ref.revision) not in historical_evidence for ref in old.evidence):
                raise ValueError("Missing superseded item's original evidence")


# Which kinds an item may be derived from. Keep aligned with src/shared/item-links.ts.
DERIVABLE_FROM = {
    "topic": frozenset(),
    "question": frozenset(),
    "proposal": frozenset({"question", "proposal"}),
    "hold": frozenset({"question", "proposal"}),
    "decision": frozenset({"proposal", "question", "hold", "decision"}),
    "action": frozenset({"decision", "proposal"}),
}


def _reaches(graph: dict[str, list[str]], start: str, target: str) -> bool:
    stack, seen = [start], set()
    while stack:
        node = stack.pop()
        if node == target:
            return True
        if node in seen:
            continue
        seen.add(node)
        stack.extend(graph.get(node, ()))
    return False


def resolve_links(output: ModelOutput, request: SummaryRequest) -> ModelOutput:
    """Links are advisory: drop unknown, ambiguous, self, wrong-kind or cyclic
    references instead of rejecting the result. Mirrors the PC-side validator."""
    items = {item.id: item for item in request.items}
    added = {change.client_key: change.kind for change in output.changes if change.op == "add"}

    def lookup(ref: str):
        # A client_key equal to an input id is ambiguous; never guess.
        if ref in added and ref not in items:
            return "new:" + ref, added[ref]
        if ref in items and ref not in added:
            return "item:" + ref, items[ref].kind
        return None

    graph = {"item:" + item.id: ["item:" + ref for ref in item.derived_from_item_ids] for item in request.items}
    changes = []
    for change in output.changes:
        own = "new:" + change.client_key if change.op == "add" else "item:" + change.item_id
        topic = None
        if change.topic_item_id is not None and change.kind != "topic":
            found = lookup(change.topic_item_id)
            if found and found[0] != own and found[1] == "topic":
                topic = change.topic_item_id
        derived: list[str] = []
        nodes: list[str] = []
        for ref in change.derived_from_item_ids:
            if len(derived) == MAX_DERIVED_LINKS:
                break
            found = lookup(ref)
            if (found is None or found[0] == own or found[0] in nodes
                    or found[1] not in DERIVABLE_FROM[change.kind] or _reaches(graph, found[0], own)):
                continue
            derived.append(ref)
            nodes.append(found[0])
        if nodes:
            graph[own] = nodes
        changes.append(change.model_copy(update={"topic_item_id": topic, "derived_from_item_ids": derived}))
    return ModelOutput(changes=changes)


def without_links(data: dict) -> dict:
    """Removes link fields from a dumped change/item for peers that predate them."""
    return {key: value for key, value in data.items() if key not in LINK_FIELDS}
