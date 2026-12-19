/**
 * Pure HTML rendering of meeting minutes, shared by clipboard (text/html),
 * PDF export and printing. Every user- or model-provided string is escaped;
 * the output never contains scripts, event handlers or remote references.
 */
import type {
  ItemKind,
  Meeting,
  MinutesSnapshot,
  SummaryItem,
  TranscriptSegment,
} from "./contracts.ts";
import {
  EXPORT_KIND_ORDER,
  ITEM_KIND_LABELS,
  ITEM_STATE_LABELS,
  itemStateLabel,
} from "./minutes-labels.ts";
import { renderFlowHtml } from "./minutes-flow.ts";

export interface MinutesDocumentInput {
  meeting: Pick<
    Meeting,
    | "title"
    | "created_at"
    | "started_at"
    | "stt_mode"
    | "minutes_state"
    | "summary_revision"
    | "pending_units"
  >;
  items: SummaryItem[];
  segments: Pick<TranscriptSegment, "id" | "start_ms" | "text">[];
  gaps: readonly unknown[];
  snapshots: Pick<MinutesSnapshot, "revision" | "partial">[];
}
export interface MinutesHtmlOptions {
  /** Appends the full transcript after the minutes sections. */
  includeTranscript?: boolean;
  /** ISO time printed in the document footer; omitted when absent. */
  generatedAt?: string;
  /** Adds the static flow diagram (inline SVG) after the minutes sections. */
  includeFlow?: boolean;
}

/** Same order and labels as the Markdown minutes export (see minutes-labels.ts). */
export const MINUTES_SECTIONS: readonly (readonly [ItemKind, string])[] =
  EXPORT_KIND_ORDER.map((kind) => [kind, ITEM_KIND_LABELS[kind]] as const);
export const MISSING_SECTION_WARNING =
  "일부 녹음 또는 인식 구간이 누락되었습니다.";
export { ITEM_STATE_LABELS, itemStateLabel };

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
/** Escapes and keeps line breaks of multi-line text. */
function escapeMultiline(value: unknown): string {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}
/** Elapsed time within the meeting, formatted like the app's evidence chips. */
export function formatOffset(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
export function formatMeetingDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}
export function sttModeLabel(mode: string): string {
  return mode === "local"
    ? "이 PC"
    : mode === "openai"
      ? "원격 Whisper (OpenAI 호환)"
      : "서버";
}
/** Mirrors the Markdown export's missing-section rule. */
export function minutesHasGaps(input: MinutesDocumentInput): boolean {
  const snap = input.snapshots.find(
    (s) => s.revision === input.meeting.summary_revision,
  );
  return Boolean(
    input.meeting.pending_units || snap?.partial || input.gaps.length,
  );
}
function evidenceLabel(
  item: SummaryItem,
  segments: Map<string, { start_ms: number }>,
): string {
  const labels = (Array.isArray(item.evidence) ? item.evidence : []).map(
    (e) => {
      const source = segments.get(e.segment_id);
      return source ? formatOffset(source.start_ms) : "시점 확인 불가";
    },
  );
  return labels.length ? labels.join(", ") : "없음";
}
function header(input: MinutesDocumentInput, statusRow: boolean): string {
  const m = input.meeting;
  const rows: [string, string][] = [
    ["날짜", formatMeetingDate(m.started_at ?? m.created_at)],
    ["인식", sttModeLabel(m.stt_mode)],
  ];
  if (statusRow) {
    rows.push([
      "상태",
      m.minutes_state === "approved" ? "사용자 확정" : "자동 초안·미확정",
    ]);
    rows.push(["버전", String(m.summary_revision)]);
  }
  return (
    `<h1>${escapeHtml(m.title)}</h1>\n<table class="meta"><tbody>\n` +
    rows
      .map(
        ([label, value]) =>
          `<tr><th scope="row">${label}</th><td>${escapeHtml(value)}</td></tr>`,
      )
      .join("\n") +
    "\n</tbody></table>\n"
  );
}
function transcriptSection(input: MinutesDocumentInput): string {
  if (!input.segments.length)
    return `<section class="transcript"><h2>녹취록</h2>\n<p class="empty">인식된 발언이 없습니다.</p></section>\n`;
  return (
    `<section class="transcript"><h2>녹취록</h2>\n` +
    input.segments
      .map(
        (s) =>
          `<p><span class="time">[${formatOffset(s.start_ms)}]</span> ${escapeMultiline(s.text)}</p>`,
      )
      .join("\n") +
    "\n</section>\n"
  );
}
function footer(options: MinutesHtmlOptions): string {
  return options.generatedAt
    ? `<p class="generated">Meetive에서 ${escapeHtml(formatMeetingDate(options.generatedAt))}에 만든 문서입니다.</p>\n`
    : "";
}

/** Minutes as an HTML fragment (no <html>/<head>), safe to paste or embed. */
export function renderMinutesHtml(
  input: MinutesDocumentInput,
  options: MinutesHtmlOptions = {},
): string {
  const segments = new Map(input.segments.map((s) => [s.id, s]));
  let out = `<article class="minutes">\n${header(input, true)}`;
  if (minutesHasGaps(input))
    out += `<p class="warning"><strong>주의:</strong> ${MISSING_SECTION_WARNING}</p>\n`;
  let visible = 0;
  for (const [kind, label] of MINUTES_SECTIONS) {
    const items = input.items.filter((i) => i.kind === kind && !i.invalidated);
    if (!items.length) continue;
    visible += items.length;
    out += `<section class="kind kind-${kind}"><h2>${label} <span class="count">(${items.length})</span></h2>\n<ul>\n`;
    for (const item of items) {
      const meta: string[] = [];
      if (kind === "action")
        meta.push(
          `담당: ${escapeHtml(item.assignee_text || "미정")}`,
          `기한: ${escapeHtml(item.due_text || "미정")}`,
        );
      meta.push(
        `상태: ${escapeHtml(itemStateLabel(item.state))}`,
        `근거: ${escapeHtml(evidenceLabel(item, segments))}`,
      );
      out +=
        `<li><p class="item-title"><strong>${escapeHtml(item.title)}</strong></p>` +
        (item.detail
          ? `<p class="item-detail">${escapeMultiline(item.detail)}</p>`
          : "") +
        `<p class="item-meta">${meta.join(" · ")}</p></li>\n`;
    }
    out += "</ul></section>\n";
  }
  if (!visible)
    out += `<p class="empty">인식된 발언 또는 생성된 회의록 항목이 없습니다.</p>\n`;
  if (options.includeFlow) out += renderFlowHtml(input.items, input.segments);
  if (options.includeTranscript) out += transcriptSection(input);
  return out + footer(options) + "</article>";
}

/** Transcript-only fragment, used for "녹취록 복사". */
export function renderTranscriptHtml(
  input: MinutesDocumentInput,
  options: Pick<MinutesHtmlOptions, "generatedAt"> = {},
): string {
  return `<article class="minutes">\n${header(input, false)}${transcriptSection(input)}${footer(options)}</article>`;
}

const PRINT_STYLE = `
@page { size: A4; margin: 16mm 15mm 18mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: "Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", "Noto Sans KR", "Noto Sans CJK KR", sans-serif; color: #1f2937; font-size: 10.5pt; line-height: 1.6; word-break: keep-all; overflow-wrap: anywhere; }
h1 { font-size: 18pt; margin: 0 0 10pt; color: #111827; }
h2 { font-size: 12.5pt; margin: 16pt 0 6pt; padding-bottom: 3pt; border-bottom: 1px solid #d1d5db; color: #1e3a8a; break-after: avoid; }
h2 .count { font-weight: normal; color: #6b7280; font-size: 10pt; }
table.meta { border-collapse: collapse; margin-bottom: 8pt; }
table.meta th { text-align: left; font-weight: 600; color: #4b5563; padding: 1pt 12pt 1pt 0; white-space: nowrap; vertical-align: top; }
table.meta td { padding: 1pt 0; }
.warning { border: 1px solid #f59e0b; background: #fffbeb; color: #92400e; padding: 6pt 9pt; border-radius: 4pt; }
ul { margin: 0; padding-left: 16pt; }
li { margin: 0 0 7pt; break-inside: avoid; }
li p { margin: 0; }
.item-detail { color: #374151; }
.item-meta { color: #6b7280; font-size: 9pt; }
.transcript p { margin: 0 0 4pt; }
.transcript .time { color: #6b7280; font-variant-numeric: tabular-nums; }
.empty { color: #6b7280; }
.generated { margin-top: 18pt; color: #9ca3af; font-size: 8.5pt; }
`;

/** Standalone print document: no scripts, no remote content (CSP blocks everything but inline styles). */
export function renderPrintDocument(fragment: string, title: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${escapeHtml(title)}</title>
<style>${PRINT_STYLE}</style>
</head>
<body>
${fragment}
</body>
</html>
`;
}

/** Windows-safe file name stem from a meeting title. */
export function safeFileStem(title: string, fallback = "Meetive"): string {
  const stem = title
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 80)
    .trim();
  return !stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)
    ? fallback
    : stem;
}
