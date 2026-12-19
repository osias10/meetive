import type {
  ModelInfo,
  SttRequest,
  SttResult,
  SttSegment,
  SummaryChange,
  SummaryRequest,
  SummaryResult,
} from "../shared/contracts.ts";
import {
  MAX_DERIVED_LINKS,
  canDeriveFrom,
  derivedIds,
  reaches,
} from "../shared/item-links.ts";

export function validateSttRequest(request: SttRequest, pcm: Uint8Array): void {
  const samples = [
    request.input_start_sample,
    request.owned_start_sample,
    request.owned_end_sample,
    request.sample_count,
  ];
  if (
    request.type !== "start" ||
    request.sample_rate !== 16000 ||
    request.language !== "ko" ||
    !samples.every((value) => Number.isSafeInteger(value) && value >= 0) ||
    request.sample_count === 0 ||
    !Number.isSafeInteger(request.input_start_sample + request.sample_count) ||
    request.owned_start_sample < request.input_start_sample ||
    request.owned_end_sample <= request.owned_start_sample ||
    request.owned_end_sample >
      request.input_start_sample + request.sample_count ||
    pcm.byteLength !== request.sample_count * 2 ||
    request.sample_count > 16000 * 120 ||
    !["preview", "final"].includes(request.purpose) ||
    !Number.isSafeInteger(request.attempt_generation) ||
    request.attempt_generation < 1 ||
    typeof request.job_id !== "string" ||
    !request.job_id ||
    typeof request.stream_id !== "string" ||
    !request.stream_id ||
    !Array.isArray(request.glossary) ||
    request.glossary.some((word) => typeof word !== "string") ||
    request.glossary.join(", ").length > 4000
  ) {
    throw new Error("INVALID_STT_REQUEST");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function modelInfo(value: unknown): value is ModelInfo {
  return (
    record(value) &&
    ["engine", "model", "revision"].every(
      (key) =>
        typeof value[key] === "string" &&
        (value[key] as string).length > 0 &&
        (value[key] as string).length <= 512,
    )
  );
}

/** Reject foreign attempts and impossible timestamps before the local writer sees a result. */
export function validateSttResult(
  value: unknown,
  request: SttRequest,
): SttResult {
  if (
    !record(value) ||
    value.type !== "result" ||
    value.job_id !== request.job_id ||
    value.attempt_generation !== request.attempt_generation ||
    !Array.isArray(value.segments) ||
    value.segments.length > 2000 ||
    !modelInfo(value.model_info)
  )
    throw new Error("INVALID_STT_RESULT");
  const readSegments = (
    input: unknown,
    start: number,
    end: number,
  ): SttSegment[] => {
    if (!Array.isArray(input) || input.length > 2000)
      throw new Error("INVALID_STT_RESULT");
    const segments: SttSegment[] = [];
    for (const segment of input) {
      if (
        !record(segment) ||
        !Number.isSafeInteger(segment.start_sample) ||
        !Number.isSafeInteger(segment.end_sample) ||
        (segment.start_sample as number) < start ||
        (segment.end_sample as number) > end ||
        (segment.end_sample as number) <= (segment.start_sample as number) ||
        typeof segment.text !== "string" ||
        segment.text.length > 20000 ||
        typeof segment.timing_precision_ms !== "number" ||
        !Number.isFinite(segment.timing_precision_ms) ||
        segment.timing_precision_ms <= 0 ||
        (segment.needs_review !== undefined &&
          typeof segment.needs_review !== "boolean")
      )
        throw new Error("INVALID_STT_RESULT");
      if (segment.text.trim()) segments.push(segment as unknown as SttSegment);
    }
    return segments;
  };
  const segments = readSegments(
    value.segments,
    request.owned_start_sample,
    request.owned_end_sample,
  );
  const rawSegments =
    value.raw_segments === undefined
      ? undefined
      : readSegments(
          value.raw_segments,
          request.input_start_sample,
          request.input_start_sample + request.sample_count,
        );
  return {
    type: "result",
    job_id: request.job_id,
    attempt_generation: request.attempt_generation,
    segments,
    ...(rawSegments === undefined ? {} : { raw_segments: rawSegments }),
    model_info: value.model_info,
  };
}

const allowedStates: Record<string, readonly string[]> = {
  topic: ["active", "resolved"],
  proposal: ["proposed", "accepted", "rejected", "withdrawn"],
  decision: ["decided", "superseded", "cancelled"],
  action: ["proposed", "assigned", "completed", "cancelled"],
  question: ["open", "resolved"],
  hold: ["on_hold", "resumed", "cancelled"],
};

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 &&
    /^[A-Za-z0-9_.:-]+$/.test(value);
}

function zonedDateTime(value: string): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = "0", zone] = parts;
  const [year, month, day, hour, minute, second] =
    [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] &&
    hour <= 23 && minute <= 59 && second <= 59 &&
    (zone === "Z" || (Number(zone.slice(1, 3)) <= 23 && Number(zone.slice(4, 6)) <= 59)) &&
    Number.isFinite(Date.parse(value));
}

export function validateSummaryResult(
  value: unknown,
  request: SummaryRequest,
): SummaryResult {
  if (
    !record(value) ||
    Object.keys(value).some((key) => !["changes", "model_info"].includes(key)) ||
    !Array.isArray(value.changes) ||
    value.changes.length > 12 ||
    !modelInfo(value.model_info) ||
    Object.keys(value.model_info).some((key) => !["engine", "model", "revision"].includes(key))
  )
    throw new Error("INVALID_SUMMARY_RESULT");
  const source = new Set(
    request.segments.map((segment) => `${segment.id}:${segment.revision}`),
  );
  const originalSource = new Set([
    ...source,
    ...(request.prior_segments ?? []).map(
      (segment) => `${segment.id}:${segment.revision}`,
    ),
  ]);
  const items = new Map(request.items.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const changes: SummaryChange[] = [];
  for (const candidate of value.changes) {
    if (
      !record(candidate) ||
      !["add", "update", "invalidate"].includes(candidate.op as string) ||
      typeof candidate.kind !== "string" ||
      !Object.hasOwn(allowedStates, candidate.kind) ||
      !allowedStates[candidate.kind]?.includes(candidate.state as string) ||
      typeof candidate.title !== "string" ||
      !candidate.title.trim() ||
      candidate.title.length > 200 ||
      typeof candidate.detail !== "string" ||
      candidate.detail.length > 2000 ||
      ![candidate.assignee_text, candidate.due_text].every(
        (field) =>
          field == null || (typeof field === "string" && field.length <= 200),
      ) ||
      !Array.isArray(candidate.evidence) ||
      candidate.evidence.length < 1 ||
      candidate.evidence.length > 100
    )
      throw new Error("INVALID_SUMMARY_RESULT");
    const allowedKeys = new Set([
      "op",
      "client_key",
      "item_id",
      "kind",
      "state",
      "title",
      "detail",
      "assignee_text",
      "due_text",
      "due_at",
      "evidence",
      "supersedes_item_id",
      "topic_item_id",
      "derived_from_item_ids",
    ]);
    if (Object.keys(candidate).some((key) => !allowedKeys.has(key)))
      throw new Error("INVALID_SUMMARY_RESULT");
    if (
      candidate.due_at != null &&
      (typeof candidate.due_at !== "string" ||
        candidate.due_at.length > 50 || !zonedDateTime(candidate.due_at))
    )
      throw new Error("INVALID_SUMMARY_RESULT");
    for (const evidence of candidate.evidence) {
      if (
        !record(evidence) ||
        Object.keys(evidence).some((key) => !["segment_id", "revision"].includes(key)) ||
        !identifier(evidence.segment_id) ||
        !Number.isSafeInteger(evidence.revision) ||
        (evidence.revision as number) < 1 ||
        !source.has(`${evidence.segment_id}:${evidence.revision}`)
      )
        throw new Error("INVALID_SUMMARY_EVIDENCE");
    }
    let key: string;
    if (candidate.op === "add") {
      if (
        (candidate.item_id !== undefined && candidate.item_id !== null) ||
        !identifier(candidate.client_key)
      )
        throw new Error("INVALID_SUMMARY_RESULT");
      key = `add:${candidate.client_key}`;
    } else {
      const item = items.get(candidate.item_id as string);
      if (
        !identifier(candidate.item_id) ||
        !item ||
        item.manual_locked ||
        item.kind !== candidate.kind ||
        candidate.client_key != null
      )
        throw new Error("INVALID_SUMMARY_TARGET");
      if (
        item.evidence.some(
          (reference) =>
            !originalSource.has(
              `${reference.segment_id}:${reference.revision}`,
            ),
        )
      )
        throw new Error("MISSING_ORIGINAL_EVIDENCE");
      key = `item:${item.id}`;
    }
    if (seen.has(key)) throw new Error("DUPLICATE_SUMMARY_CHANGE");
    seen.add(key);
    if (candidate.supersedes_item_id != null) {
      const superseded = items.get(candidate.supersedes_item_id as string);
      if (
        !identifier(candidate.supersedes_item_id) ||
        !superseded ||
        superseded.manual_locked ||
        superseded.id === candidate.item_id
      )
        throw new Error("INVALID_SUMMARY_TARGET");
      if (superseded.evidence.some((reference) =>
        !originalSource.has(`${reference.segment_id}:${reference.revision}`)))
        throw new Error("MISSING_ORIGINAL_EVIDENCE");
    }
    changes.push({
      ...candidate,
      assignee_text: candidate.assignee_text ?? null,
      due_text: candidate.due_text ?? null,
      due_at: candidate.due_at ?? null,
    } as unknown as SummaryChange);
  }
  resolveSummaryLinks(changes, request);
  return { changes, model_info: value.model_info };
}

/**
 * Link fields are advisory: an unknown, ambiguous, self, wrong-kind or cyclic
 * reference is dropped instead of rejecting the result. A reference names an
 * input item id or the client_key of an add in the same response. Fields absent
 * from the model output stay absent (older servers never send them).
 */
export function resolveSummaryLinks(
  changes: SummaryChange[],
  request: SummaryRequest,
): void {
  const items = new Map(request.items.map((item) => [item.id, item]));
  const added = new Map<string, SummaryChange["kind"]>();
  for (const change of changes)
    if (change.op === "add" && change.client_key)
      added.set(change.client_key, change.kind);
  const lookup = (ref: unknown) => {
    if (!identifier(ref)) return null;
    const asNew = added.get(ref);
    const asItem = items.get(ref);
    // A client_key that equals an input id is ambiguous; never guess.
    if (asNew && !asItem) return { node: `new:${ref}`, kind: asNew };
    if (asItem && !asNew) return { node: `item:${ref}`, kind: asItem.kind };
    return null;
  };
  const graph = new Map<string, string[]>(
    request.items.map((item) => [
      `item:${item.id}`,
      derivedIds(item.derived_from_item_ids).map((id) => `item:${id}`),
    ]),
  );
  for (const change of changes) {
    const own =
      change.op === "add" ? `new:${change.client_key}` : `item:${change.item_id}`;
    if (Object.hasOwn(change, "topic_item_id")) {
      const topic = change.kind === "topic" ? null : lookup(change.topic_item_id);
      change.topic_item_id =
        topic && topic.node !== own && topic.kind === "topic"
          ? (change.topic_item_id as string)
          : null;
    }
    if (Object.hasOwn(change, "derived_from_item_ids")) {
      const refs = Array.isArray(change.derived_from_item_ids)
        ? change.derived_from_item_ids
        : [];
      const kept: string[] = [];
      const nodes: string[] = [];
      for (const ref of refs) {
        if (kept.length === MAX_DERIVED_LINKS) break;
        const source = lookup(ref);
        if (
          !source ||
          source.node === own ||
          nodes.includes(source.node) ||
          !canDeriveFrom(change.kind, source.kind) ||
          reaches(graph, source.node, own)
        )
          continue;
        kept.push(ref as string);
        nodes.push(source.node);
      }
      if (nodes.length) graph.set(own, nodes);
      change.derived_from_item_ids = kept;
    }
  }
}
