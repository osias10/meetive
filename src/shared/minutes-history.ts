/** Pure helpers for the minutes change history: listing and item-level diff. */
import type {
  ItemKind,
  MinutesHistoryEntry,
  MinutesVersionKind,
  SummaryItem,
} from "./contracts.ts";

/** Most history entries returned at once (approved versions are always kept). */
export const MINUTES_HISTORY_LIMIT = 200;
/** Manual-edit versions retained per meeting; older ones are pruned on write. */
export const MINUTES_EDIT_LIMIT = 100;

export const VERSION_KIND_LABELS: Record<MinutesVersionKind, string> = {
  live: "자동 정리",
  final: "최종 회의록",
  approved: "검토 완료(승인)",
  manual: "직접 수정",
};

export interface SnapshotVersionSource {
  id: string;
  revision: number;
  kind: string;
  created_at: string;
  approved_at: string | null;
  partial: boolean;
  items: SummaryItem[];
}
export interface EditVersionSource {
  id: string;
  revision: number;
  created_at: string;
  items: SummaryItem[];
}

const KINDS: readonly ItemKind[] = [
  "topic",
  "proposal",
  "decision",
  "action",
  "question",
  "hold",
];

/** Keeps only well-formed item objects from a stored payload. */
export function parseVersionItems(payload: unknown): SummaryItem[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(
    (item): item is SummaryItem =>
      !!item &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      typeof item.title === "string" &&
      KINDS.includes(item.kind) &&
      typeof item.state === "string",
  );
}
export function visibleItems(items: SummaryItem[]): SummaryItem[] {
  return items.filter((item) => !item.invalidated);
}
export function countItems(items: SummaryItem[]): {
  item_count: number;
  counts: Partial<Record<ItemKind, number>>;
} {
  const counts: Partial<Record<ItemKind, number>> = {};
  const visible = visibleItems(items);
  for (const item of visible) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  return { item_count: visible.length, counts };
}
export function snapshotEntry(
  source: SnapshotVersionSource,
  currentRevision: number,
): MinutesHistoryEntry {
  return {
    id: source.id,
    source: "snapshot",
    kind: source.approved_at
      ? "approved"
      : source.kind === "final"
        ? "final"
        : "live",
    revision: source.revision,
    created_at: source.created_at,
    approved_at: source.approved_at,
    partial: source.partial,
    ...countItems(source.items),
    current: source.revision === currentRevision,
  };
}
export function editEntry(
  source: EditVersionSource,
  currentRevision: number,
): MinutesHistoryEntry {
  return {
    id: source.id,
    source: "edit",
    kind: "manual",
    revision: source.revision,
    created_at: source.created_at,
    approved_at: null,
    partial: false,
    ...countItems(source.items),
    current: source.revision === currentRevision,
  };
}
/** Newest first by revision (ties by time); approved versions survive the limit. */
export function buildMinutesHistory(
  snapshots: SnapshotVersionSource[],
  edits: EditVersionSource[],
  currentRevision: number,
  limit = MINUTES_HISTORY_LIMIT,
): MinutesHistoryEntry[] {
  const all = [
    ...snapshots.map((s) => snapshotEntry(s, currentRevision)),
    ...edits.map((e) => editEntry(e, currentRevision)),
  ].sort(
    (a, b) =>
      b.revision - a.revision ||
      Date.parse(b.created_at) - Date.parse(a.created_at) ||
      a.id.localeCompare(b.id),
  );
  const kept = new Set(all.slice(0, limit).map((entry) => entry.id));
  return all.filter((entry) => kept.has(entry.id) || entry.approved_at);
}

export type ItemDiffField =
  "kind" | "title" | "detail" | "state" | "assignee_text" | "due_text";
export const ITEM_DIFF_FIELDS: readonly ItemDiffField[] = [
  "kind",
  "title",
  "detail",
  "state",
  "assignee_text",
  "due_text",
];
export const ITEM_DIFF_FIELD_LABELS: Record<ItemDiffField, string> = {
  kind: "분류",
  title: "제목",
  detail: "내용",
  state: "상태",
  assignee_text: "담당",
  due_text: "기한",
};
export interface ItemChange {
  before: SummaryItem;
  after: SummaryItem;
  fields: ItemDiffField[];
}
export interface MinutesDiff {
  added: SummaryItem[];
  removed: SummaryItem[];
  changed: ItemChange[];
  unchanged: SummaryItem[];
}
const norm = (value: unknown) =>
  value === null || value === undefined ? "" : String(value).trim();

/**
 * Item-level diff from `before` (an older version) to `after` (usually the
 * current minutes). Items match by id; invalidated items count as absent.
 */
export function diffMinutes(
  before: SummaryItem[],
  after: SummaryItem[],
): MinutesDiff {
  const oldItems = new Map(visibleItems(before).map((i) => [i.id, i]));
  const newItems = new Map(visibleItems(after).map((i) => [i.id, i]));
  const diff: MinutesDiff = {
    added: [],
    removed: [],
    changed: [],
    unchanged: [],
  };
  for (const [id, item] of newItems) {
    const previous = oldItems.get(id);
    if (!previous) {
      diff.added.push(item);
      continue;
    }
    const fields = ITEM_DIFF_FIELDS.filter(
      (field) => norm(previous[field]) !== norm(item[field]),
    );
    if (fields.length)
      diff.changed.push({ before: previous, after: item, fields });
    else diff.unchanged.push(item);
  }
  for (const [id, item] of oldItems)
    if (!newItems.has(id)) diff.removed.push(item);
  return diff;
}
