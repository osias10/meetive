import type {
  ItemKind,
  SummaryItem,
  TranscriptSegment,
} from "../shared/contracts";
import {
  ITEM_DIFF_FIELD_LABELS,
  type ItemDiffField,
} from "../shared/minutes-history";
import { ITEM_KIND_LABELS, itemStateLabel } from "../shared/minutes-labels";
import { Icon, type IconName } from "./icons";

const kindIcons: Record<ItemKind, IconName> = {
  topic: "book",
  proposal: "sparkles",
  decision: "check",
  action: "checklist",
  question: "alert",
  hold: "pause",
};
/** Panel labels come from the shared map so exports and the panel cannot drift. */
export const kinds = Object.fromEntries(
  (Object.keys(kindIcons) as ItemKind[]).map((kind) => [
    kind,
    { label: ITEM_KIND_LABELS[kind], icon: kindIcons[kind] },
  ]),
) as Record<ItemKind, { label: string; icon: IconName }>;
export const kindOrder: ItemKind[] = [
  "decision",
  "action",
  "topic",
  "proposal",
  "question",
  "hold",
];
export function timeLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export type NoteDiff =
  | { status: "added" | "removed" }
  | { status: "changed"; before: SummaryItem; fields: ItemDiffField[] };

const diffStatusLabels = {
  added: "추가됨",
  removed: "삭제됨",
  changed: "변경됨",
} as const;

function fieldText(item: SummaryItem, field: ItemDiffField): string {
  if (field === "kind") return kinds[item.kind]?.label ?? item.kind;
  if (field === "state") return itemStateLabel(item.state);
  const value = item[field];
  return value ? String(value) : "(비어 있음)";
}

/**
 * One minutes item card. Without `onEdit` it is read-only (history view);
 * evidence whose transcript segment no longer exists is shown but not linked.
 */
export function NoteCard({
  item,
  segments,
  onEdit,
  onEvidence,
  diff,
}: {
  item: SummaryItem;
  segments: TranscriptSegment[];
  onEdit?: () => void;
  onEvidence: (segmentId: string) => void;
  diff?: NoteDiff;
}) {
  const classes = ["note-card"];
  if (item.needs_review) classes.push("needs-review");
  if (diff) classes.push(`diff-${diff.status}`);
  return (
    <article className={classes.join(" ")}>
      <div className="note-card-title">
        <h4>{item.title}</h4>
        {diff && (
          <span className={`diff-badge diff-badge-${diff.status}`}>
            {diffStatusLabels[diff.status]}
          </span>
        )}
        {onEdit && (
          <button className="icon-button" onClick={onEdit} title="항목 수정">
            <Icon name="edit" size={14} />
          </button>
        )}
      </div>
      {item.detail && <p>{item.detail}</p>}
      {item.kind === "action" && (
        <div className="action-meta">
          <span>
            <Icon name="monitor" size={12} />
            {item.assignee_text || "담당자 미정"}
          </span>
          <span>
            <Icon name="clock" size={12} />
            {item.due_text || "기한 미정"}
          </span>
        </div>
      )}
      {diff?.status === "changed" && (
        <dl className="diff-fields">
          {diff.fields.map((field) => (
            <div key={field}>
              <dt>{ITEM_DIFF_FIELD_LABELS[field]}</dt>
              <dd>
                <del>{fieldText(diff.before, field)}</del>
                <Icon name="arrow" size={11} />
                <ins>{fieldText(item, field)}</ins>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="note-card-footer">
        <div className="evidence-chips">
          {(Array.isArray(item.evidence) ? item.evidence : [])
            .slice(0, 3)
            .map((evidence) => {
              const source = segments.find(
                (segment) => segment.id === evidence.segment_id,
              );
              if (!onEdit && !source)
                return (
                  <span
                    className="evidence-missing"
                    key={`${evidence.segment_id}-${evidence.revision}`}
                    title="이 근거 발언은 현재 녹취록에 없습니다."
                  >
                    <Icon name="file" size={10} />
                    근거 발언
                  </span>
                );
              return (
                <button
                  key={`${evidence.segment_id}-${evidence.revision}`}
                  title="근거 발언 보기"
                  onClick={() => onEvidence(evidence.segment_id)}
                >
                  <Icon name="file" size={10} />
                  {source ? timeLabel(source.start_ms) : "근거 발언"}
                </button>
              );
            })}
        </div>
        {item.manual_locked && (
          <span className="manual-label">
            <Icon name="lock" size={10} />
            직접 수정
          </span>
        )}
        {item.needs_review && <span className="review-label">재확인 필요</span>}
      </div>
    </article>
  );
}
