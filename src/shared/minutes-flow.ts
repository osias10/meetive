/**
 * Pure layout of the minutes flow diagram ("흐름도"): one group per topic, and
 * inside it 질문·제안 → 결정·보류 → 할 일 columns connected by derived-from
 * arrows, plus dashed "대체됨" arrows for supersedes links. The same layout feeds
 * the in-app React SVG and the static SVG embedded in PDF/print documents.
 *
 * Only grouping is ever inferred (nearest preceding topic by evidence time);
 * arrows come exclusively from stored links. Same input → same positions.
 */
import type { ItemKind, SummaryItem } from "./contracts.ts";
import { ITEM_KIND_LABELS, itemStateLabel } from "./minutes-labels.ts";
import {
  MAX_DERIVED_LINKS,
  canDeriveFrom,
  derivedIds,
  reaches,
} from "./item-links.ts";

export const FLOW_EMPTY_TEXT = "아직 정리된 내용이 없습니다.";
export const FLOW_SUPERSEDED_LABEL = "대체됨";
export const FLOW_ESTIMATED_LABEL = "추정";
export const FLOW_ESTIMATED_HINT = "주제가 지정되지 않아 발언 시점으로 주제를 추정했습니다.";
export const FLOW_OTHER_LABEL = "기타";
export const FLOW_OTHER_TITLE = "주제가 정해지지 않은 항목";
/** Column contents, left to right. */
export const FLOW_COLUMNS: readonly (readonly ItemKind[])[] = [
  ["question", "proposal"],
  ["decision", "hold"],
  ["action"],
];
export const FLOW_LEGEND = `${FLOW_COLUMNS.map((kinds) =>
  kinds.map((kind) => ITEM_KIND_LABELS[kind]).join("·"),
).join(" → ")} · 점선: ${FLOW_SUPERSEDED_LABEL} · ${FLOW_ESTIMATED_LABEL}: 주제를 발언 시점으로 추정`;
/** Same hues as the panel's CSS variables (--ink, --amber, --red, --green, --muted, --blue). */
export const FLOW_KIND_COLORS: Record<ItemKind, string> = {
  topic: "#23324a",
  proposal: "#ab792b",
  question: "#dc6268",
  decision: "#348677",
  hold: "#8490a2",
  action: "#3268d4",
};

const PAD_LEFT = 14;
const PAD_RIGHT = 36; // room for same-column arrows that bulge to the right
const PAD_Y = 12;
const COLUMN_WIDTH = 172;
const COLUMN_GAP = 44;
const HEADER_HEIGHT = 34;
const HEADER_GAP = 12;
const NODE_HEIGHT = 62;
const ACTION_HEIGHT = 78;
const ROW_GAP = 12;
const GROUP_GAP = 22;
const NODE_PADDING = 12;
const TITLE_SIZE = 12;
const META_SIZE = 10;
const CONTENT_WIDTH = COLUMN_WIDTH * 3 + COLUMN_GAP * 2;

export interface FlowNode {
  id: string;
  kind: ItemKind;
  /** Full title and detail for tooltips; `lines` is the wrapped, truncated title. */
  title: string;
  detail: string;
  /** "제안 · 수용됨" */
  label: string;
  lines: string[];
  /** Action only: "담당 … · 기한 …". */
  meta: string | null;
  /** Grouped by evidence time instead of an explicit topic link. */
  inferred: boolean;
  /** First evidence segment id, for jumping to the transcript. */
  evidence: string | null;
  /** -1 for a topic header. */
  column: number;
  group: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface FlowGroup {
  id: string;
  /** Header node; null for the "기타" group. */
  topic: FlowNode | null;
  label: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  nodes: FlowNode[];
}
export interface FlowEdge {
  id: string;
  type: "derived" | "supersedes";
  from: string;
  to: string;
  path: string;
  /** Arrowhead triangle points at the target end. */
  arrow: string;
  label: { x: number; y: number; width: number; text: string } | null;
  /** Group of both ends, or null when the edge crosses groups. */
  group: string | null;
}
export interface FlowLayout {
  width: number;
  height: number;
  groups: FlowGroup[];
  edges: FlowEdge[];
  nodeCount: number;
}
export interface FlowSegmentTime {
  id: string;
  start_ms: number;
}

const OTHER_GROUP = "flow-other";
const round = (value: number) => Math.round(value * 10) / 10;
const wide =
  /[ᄀ-ᇿ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;

function charWidth(char: string, size: number): number {
  if (wide.test(char)) return size;
  if (char === " ") return size * 0.32;
  return size * (/[A-Z0-9@%&MW]/.test(char) ? 0.66 : 0.56);
}
export function textWidth(text: string, size: number): number {
  let width = 0;
  for (const char of text) width += charWidth(char, size);
  return width;
}
function clean(text: unknown): string {
  return String(text ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
/** Greedy wrap to `maxLines`, preferring spaces; the last line ends with "…" when cut. */
export function wrapText(
  text: string,
  maxWidth: number,
  size: number,
  maxLines: number,
): string[] {
  const chars = [...clean(text)];
  const lines: string[] = [];
  let index = 0;
  while (index < chars.length && lines.length < maxLines) {
    let width = 0;
    let end = index;
    while (end < chars.length && width + charWidth(chars[end], size) <= maxWidth) {
      width += charWidth(chars[end], size);
      end++;
    }
    if (end === index) end++; // a single glyph wider than the line
    const last = lines.length === maxLines - 1;
    if (end < chars.length && !last) {
      const space = chars.lastIndexOf(" ", end);
      if (space > index + (end - index) * 0.4) end = space + 1;
    }
    if (end < chars.length && last) {
      let line = chars.slice(index, end).join("").trimEnd();
      while (line && textWidth(`${line}…`, size) > maxWidth)
        line = [...line].slice(0, -1).join("").trimEnd();
      lines.push(`${line}…`);
      return lines;
    }
    lines.push(chars.slice(index, end).join("").trim());
    index = end;
    while (chars[index] === " ") index++;
  }
  return lines.length ? lines : [""];
}

function columnOf(kind: ItemKind): number {
  return FLOW_COLUMNS.findIndex((kinds) => kinds.includes(kind));
}
function wellFormed(item: unknown): item is SummaryItem {
  return (
    !!item &&
    typeof item === "object" &&
    typeof (item as SummaryItem).id === "string" &&
    typeof (item as SummaryItem).title === "string" &&
    Object.hasOwn(FLOW_KIND_COLORS, (item as SummaryItem).kind)
  );
}

function makeNode(
  item: SummaryItem,
  group: string,
  inferred: boolean,
  column: number,
): FlowNode {
  const evidence = Array.isArray(item.evidence) ? item.evidence : [];
  const header = column < 0;
  const width = header ? CONTENT_WIDTH : COLUMN_WIDTH;
  const label = `${ITEM_KIND_LABELS[item.kind]} · ${itemStateLabel(String(item.state ?? ""))}`;
  const meta =
    item.kind === "action"
      ? wrapText(
          `담당 ${clean(item.assignee_text) || "미정"} · 기한 ${clean(item.due_text) || "미정"}`,
          width - NODE_PADDING * 2,
          META_SIZE,
          1,
        )[0]
      : null;
  return {
    id: item.id,
    kind: item.kind,
    title: clean(item.title),
    detail: clean(item.detail),
    label,
    lines: header
      ? wrapText(
          item.title,
          width - NODE_PADDING * 2 - textWidth(label, META_SIZE) - 16,
          TITLE_SIZE + 1,
          1,
        )
      : wrapText(item.title, width - NODE_PADDING * 2, TITLE_SIZE, 2),
    meta,
    inferred,
    evidence:
      typeof evidence[0]?.segment_id === "string" ? evidence[0].segment_id : null,
    column,
    group,
    x: 0,
    y: 0,
    width,
    height: header ? HEADER_HEIGHT : item.kind === "action" ? ACTION_HEIGHT : NODE_HEIGHT,
  };
}

function point(node: FlowNode, side: "left" | "right") {
  return {
    x: side === "left" ? node.x : node.x + node.width,
    y: node.y + node.height / 2,
  };
}
function edgeGeometry(from: FlowNode, to: FlowNode) {
  let start, end, c1, c2;
  if (from.column >= 0 && to.column >= 0 && from.column !== to.column) {
    const forward = from.column < to.column;
    start = point(from, forward ? "right" : "left");
    end = point(to, forward ? "left" : "right");
    const dx = Math.max(20, Math.abs(end.x - start.x) / 2) * (forward ? 1 : -1);
    c1 = { x: start.x + dx, y: start.y };
    c2 = { x: end.x - dx, y: end.y };
  } else {
    // Same column (or a topic header): loop out to the right of both boxes.
    start = point(from, "right");
    end = point(to, "right");
    const bulge = 24 + Math.min(10, Math.abs(end.y - start.y) / 20);
    const x = Math.max(start.x, end.x) + bulge;
    c1 = { x, y: start.y };
    c2 = { x, y: end.y };
  }
  const path = `M${round(start.x)} ${round(start.y)} C${round(c1.x)} ${round(c1.y)} ${round(c2.x)} ${round(c2.y)} ${round(end.x)} ${round(end.y)}`;
  let dx = end.x - c2.x;
  let dy = end.y - c2.y;
  const length = Math.hypot(dx, dy) || 1;
  dx /= length;
  dy /= length;
  const base = { x: end.x - dx * 8, y: end.y - dy * 8 };
  const arrow = [
    [end.x, end.y],
    [base.x - dy * 4, base.y + dx * 4],
    [base.x + dy * 4, base.y - dx * 4],
  ]
    .map(([x, y]) => `${round(x)},${round(y)}`)
    .join(" ");
  const mid = {
    x: 0.125 * start.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * end.x,
    y: 0.125 * start.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * end.y,
  };
  return { path, arrow, mid };
}

/** Lays out the visible (non-invalidated) items. */
export function layoutMinutesFlow(
  items: readonly SummaryItem[],
  segments: readonly FlowSegmentTime[],
): FlowLayout {
  const starts = new Map<string, number>();
  for (const segment of segments)
    if (Number.isFinite(segment.start_ms)) starts.set(segment.id, segment.start_ms);
  const visible = items.filter((item) => wellFormed(item) && !item.invalidated);
  const time = new Map(
    visible.map((item) => {
      let earliest = Infinity;
      for (const evidence of Array.isArray(item.evidence) ? item.evidence : []) {
        const start = starts.get(evidence?.segment_id);
        if (start !== undefined && start < earliest) earliest = start;
      }
      return [item.id, earliest] as const;
    }),
  );
  const order = (a: SummaryItem, b: SummaryItem) =>
    time.get(a.id)! - time.get(b.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  // Duplicate ids (only possible in damaged imports) keep their first occurrence.
  const byId = new Map<string, SummaryItem>();
  for (const item of [...visible].sort(order))
    if (!byId.has(item.id)) byId.set(item.id, item);
  const sorted = [...byId.values()];
  const topics = sorted.filter((item) => item.kind === "topic");

  const membership = new Map<string, { group: string; inferred: boolean }>();
  for (const item of sorted) {
    if (item.kind === "topic") continue;
    const explicit =
      typeof item.topic_item_id === "string" ? byId.get(item.topic_item_id) : undefined;
    if (explicit?.kind === "topic") {
      membership.set(item.id, { group: explicit.id, inferred: false });
      continue;
    }
    const at = time.get(item.id)!;
    let nearest: SummaryItem | undefined;
    if (Number.isFinite(at))
      for (const topic of topics) if (time.get(topic.id)! <= at) nearest = topic;
    membership.set(
      item.id,
      nearest ? { group: nearest.id, inferred: true } : { group: OTHER_GROUP, inferred: false },
    );
  }

  const nodes = new Map<string, FlowNode>();
  const groups: FlowGroup[] = [];
  const groupIds = [
    ...topics.map((topic) => topic.id),
    ...(sorted.some((item) => membership.get(item.id)?.group === OTHER_GROUP)
      ? [OTHER_GROUP]
      : []),
  ];
  let y = PAD_Y;
  for (const groupId of groupIds) {
    const topicItem = byId.get(groupId);
    const header = topicItem ? makeNode(topicItem, groupId, false, -1) : null;
    if (header) {
      header.x = PAD_LEFT;
      header.y = y;
      nodes.set(header.id, header);
    }
    const bottoms = FLOW_COLUMNS.map(() => y + HEADER_HEIGHT + HEADER_GAP);
    const members: FlowNode[] = [];
    for (const item of sorted) {
      const member = membership.get(item.id);
      if (!member || member.group !== groupId) continue;
      const column = columnOf(item.kind);
      const node = makeNode(item, groupId, member.inferred, column);
      node.x = PAD_LEFT + column * (COLUMN_WIDTH + COLUMN_GAP);
      node.y = bottoms[column];
      bottoms[column] += node.height + ROW_GAP;
      nodes.set(node.id, node);
      members.push(node);
    }
    const bottom = members.length
      ? Math.max(...bottoms) - ROW_GAP
      : y + HEADER_HEIGHT;
    groups.push({
      id: groupId,
      topic: header,
      label: header ? ITEM_KIND_LABELS.topic : FLOW_OTHER_LABEL,
      title: header ? header.title : FLOW_OTHER_TITLE,
      x: PAD_LEFT,
      y,
      width: CONTENT_WIDTH,
      height: bottom - y,
      nodes: members,
    });
    y = bottom + GROUP_GAP;
  }

  const edges: FlowEdge[] = [];
  const graph = new Map<string, string[]>();
  const addEdge = (type: FlowEdge["type"], from: FlowNode, to: FlowNode) => {
    const geometry = edgeGeometry(from, to);
    const labelWidth = textWidth(FLOW_SUPERSEDED_LABEL, META_SIZE) + 8;
    edges.push({
      id: `${type}:${from.id}:${to.id}`,
      type,
      from: from.id,
      to: to.id,
      path: geometry.path,
      arrow: geometry.arrow,
      label:
        type === "supersedes"
          ? {
              x: round(geometry.mid.x),
              y: round(geometry.mid.y),
              width: round(labelWidth),
              text: FLOW_SUPERSEDED_LABEL,
            }
          : null,
      group: from.group === to.group ? from.group : null,
    });
  };
  for (const item of sorted) {
    const target = nodes.get(item.id)!;
    const sources: string[] = [];
    for (const ref of derivedIds(item.derived_from_item_ids)) {
      if (sources.length === MAX_DERIVED_LINKS) break;
      const source = byId.get(ref);
      if (
        !source ||
        source.id === item.id ||
        sources.includes(source.id) ||
        !canDeriveFrom(item.kind, source.kind) ||
        reaches(graph, source.id, item.id)
      )
        continue;
      sources.push(source.id);
      graph.set(item.id, sources);
      addEdge("derived", nodes.get(source.id)!, target);
    }
  }
  for (const item of sorted) {
    const old =
      typeof item.supersedes_item_id === "string"
        ? nodes.get(item.supersedes_item_id)
        : undefined;
    if (old && old.id !== item.id) addEdge("supersedes", nodes.get(item.id)!, old);
  }
  return {
    width: PAD_LEFT + CONTENT_WIDTH + PAD_RIGHT,
    height: groups.length ? y - GROUP_GAP + PAD_Y : 0,
    groups,
    edges,
    nodeCount: nodes.size,
  };
}

// ---- Static SVG for PDF/print ------------------------------------------------

function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
const MUTED = "#6b7280";
const INK = "#1f2937";
const LINE = "#9aa5b5";

function nodeSvg(node: FlowNode): string {
  const color = FLOW_KIND_COLORS[node.kind];
  const x = round(node.x);
  const y = round(node.y);
  let out = `<g><rect x="${x}" y="${y}" width="${node.width}" height="${node.height}" rx="7" fill="${node.column < 0 ? "#f4f6fa" : "#ffffff"}" stroke="${color}" stroke-width="1"/>`;
  out += `<rect x="${x}" y="${y}" width="4" height="${node.height}" rx="2" fill="${color}"/>`;
  if (node.column < 0) {
    out += `<text x="${x + NODE_PADDING}" y="${y + 22}" font-size="${META_SIZE}" font-weight="600" fill="${color}">${escapeXml(node.label)}</text>`;
    out += `<text x="${round(x + NODE_PADDING + textWidth(node.label, META_SIZE) + 12)}" y="${y + 22}" font-size="${TITLE_SIZE + 1}" font-weight="600" fill="${INK}">${escapeXml(node.lines[0])}</text>`;
    return out + "</g>";
  }
  out += `<text x="${x + NODE_PADDING}" y="${y + 17}" font-size="${META_SIZE}" font-weight="600" fill="${color}">${escapeXml(node.label)}</text>`;
  if (node.inferred)
    out += `<text x="${x + node.width - 8}" y="${y + 17}" font-size="9" text-anchor="end" fill="${MUTED}">${FLOW_ESTIMATED_LABEL}</text>`;
  node.lines.forEach((line, index) => {
    out += `<text x="${x + NODE_PADDING}" y="${y + 35 + index * 16}" font-size="${TITLE_SIZE}" fill="${INK}">${escapeXml(line)}</text>`;
  });
  if (node.meta)
    out += `<text x="${x + NODE_PADDING}" y="${y + 69}" font-size="${META_SIZE}" fill="${MUTED}">${escapeXml(node.meta)}</text>`;
  return out + "</g>";
}
function edgeSvg(edge: FlowEdge): string {
  const dashed = edge.type === "supersedes" ? ` stroke-dasharray="5 4"` : "";
  return `<path d="${edge.path}" fill="none" stroke="${LINE}" stroke-width="1.4"${dashed}/><polygon points="${edge.arrow}" fill="${LINE}"/>`;
}
function labelSvg(edge: FlowEdge): string {
  if (!edge.label) return "";
  const { x, y, width, text } = edge.label;
  return `<rect x="${round(x - width / 2)}" y="${round(y - 8)}" width="${width}" height="16" rx="4" fill="#ffffff" stroke="${LINE}" stroke-width="0.8"/><text x="${x}" y="${round(y + 3.5)}" font-size="${META_SIZE}" text-anchor="middle" fill="${MUTED}">${escapeXml(text)}</text>`;
}

/**
 * Static flow section for print/PDF: one inline SVG per topic group so page
 * breaks fall between groups. No scripts, ids, links or external references;
 * every text node is escaped. Edges between different groups are omitted here.
 */
export function renderFlowHtml(
  items: readonly SummaryItem[],
  segments: readonly FlowSegmentTime[],
): string {
  const layout = layoutMinutesFlow(items, segments);
  let out = `<section class="flow"><h2>흐름도</h2>\n`;
  if (!layout.groups.length)
    return out + `<p class="empty">${FLOW_EMPTY_TEXT}</p></section>\n`;
  out += `<p class="item-meta">${escapeXml(FLOW_LEGEND)}</p>\n`;
  for (const group of layout.groups) {
    const top = round(group.y - 6);
    const height = round(group.height + 12);
    const edges = layout.edges.filter((edge) => edge.group === group.id);
    out +=
      `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXml(`${group.label}: ${group.title}`)}" viewBox="0 ${top} ${layout.width} ${height}" width="${layout.width}" height="${height}" style="display:block;width:100%;height:auto;max-width:${layout.width}px;margin:0 0 10pt;break-inside:avoid;page-break-inside:avoid">` +
      edges.map(edgeSvg).join("") +
      (group.topic
        ? nodeSvg(group.topic)
        : `<g><rect x="${group.x}" y="${round(group.y)}" width="${group.width}" height="${HEADER_HEIGHT}" rx="7" fill="#f4f6fa" stroke="${LINE}" stroke-width="1"/><text x="${group.x + NODE_PADDING}" y="${round(group.y + 22)}" font-size="${META_SIZE}" font-weight="600" fill="${MUTED}">${FLOW_OTHER_LABEL}</text><text x="${round(group.x + NODE_PADDING + textWidth(FLOW_OTHER_LABEL, META_SIZE) + 12)}" y="${round(group.y + 22)}" font-size="${TITLE_SIZE + 1}" font-weight="600" fill="${INK}">${FLOW_OTHER_TITLE}</text></g>`) +
      group.nodes.map(nodeSvg).join("") +
      edges.map(labelSvg).join("") +
      `</svg>\n`;
  }
  return out + "</section>\n";
}
