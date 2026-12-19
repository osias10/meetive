/**
 * Single source of truth for minutes labels, shared by the in-app panel,
 * the Markdown export, clipboard/PDF/print HTML and the history view.
 */
import type { ItemKind } from "./contracts.ts";

export const ITEM_KIND_LABELS: Record<ItemKind, string> = {
  topic: "주요 논의",
  proposal: "제안",
  decision: "결정사항",
  action: "할 일",
  question: "확인할 내용",
  hold: "보류",
};
/** Section order of exported documents (Markdown, clipboard, PDF/print). */
export const EXPORT_KIND_ORDER: readonly ItemKind[] = [
  "topic",
  "proposal",
  "decision",
  "action",
  "question",
  "hold",
];
export const ITEM_STATE_LABELS: Record<string, string> = {
  active: "진행 중",
  resolved: "해결됨",
  proposed: "제안됨",
  accepted: "수용됨",
  rejected: "거절됨",
  withdrawn: "철회됨",
  decided: "결정됨",
  superseded: "대체됨",
  cancelled: "취소됨",
  assigned: "배정됨",
  completed: "완료됨",
  open: "미해결",
  on_hold: "보류 중",
  resumed: "재개됨",
};
export function itemStateLabel(state: string): string {
  return ITEM_STATE_LABELS[state] ?? state;
}
