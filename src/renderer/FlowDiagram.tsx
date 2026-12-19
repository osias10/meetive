import { useEffect, useMemo, useRef, useState } from "react";
import type { SummaryItem, TranscriptSegment } from "../shared/contracts";
import {
  FLOW_EMPTY_TEXT,
  FLOW_ESTIMATED_HINT,
  FLOW_ESTIMATED_LABEL,
  FLOW_LEGEND,
  FLOW_OTHER_LABEL,
  FLOW_OTHER_TITLE,
  layoutMinutesFlow,
  textWidth,
  type FlowEdge,
  type FlowNode,
} from "../shared/minutes-flow";
import { Icon } from "./icons";
import "./flow-diagram.css";

const ZOOM_STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5];

function FlowNodeView({
  node,
  onEvidence,
}: {
  node: FlowNode;
  onEvidence: (segmentId: string) => void;
}) {
  const header = node.column < 0;
  const open = () => {
    if (node.evidence) onEvidence(node.evidence);
  };
  const tooltip = [node.title, node.detail, node.inferred ? FLOW_ESTIMATED_HINT : ""]
    .filter(Boolean)
    .join("\n");
  return (
    <g
      className={`flow-node kind-${node.kind}${header ? " flow-header" : ""}${node.evidence ? " clickable" : ""}`}
      transform={`translate(${node.x} ${node.y})`}
      role={node.evidence ? "button" : undefined}
      tabIndex={node.evidence ? 0 : undefined}
      aria-label={`${node.label} ${node.title}`}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      }}
    >
      <title>{tooltip}</title>
      <rect className="flow-box" width={node.width} height={node.height} rx={7} />
      <rect className="flow-accent" width={4} height={node.height} rx={2} />
      {header ? (
        <>
          <text className="flow-kind" x={12} y={22}>
            {node.label}
          </text>
          <text
            className="flow-header-title"
            x={12 + textWidth(node.label, 10) + 12}
            y={22}
          >
            {node.lines[0]}
          </text>
        </>
      ) : (
        <>
          <text className="flow-kind" x={12} y={17}>
            {node.label}
          </text>
          {node.inferred && (
            <text className="flow-estimated" x={node.width - 8} y={17}>
              {FLOW_ESTIMATED_LABEL}
            </text>
          )}
          {node.lines.map((line, index) => (
            <text className="flow-title" key={index} x={12} y={35 + index * 16}>
              {line}
            </text>
          ))}
          {node.meta && (
            <text className="flow-meta" x={12} y={69}>
              {node.meta}
            </text>
          )}
        </>
      )}
    </g>
  );
}

function FlowEdgeView({ edge }: { edge: FlowEdge }) {
  return (
    <g className={`flow-edge ${edge.type}`}>
      <path d={edge.path} />
      <polygon points={edge.arrow} />
    </g>
  );
}

/** Live 흐름도 of the current minutes; re-lays out whenever items change. */
export function FlowDiagram({
  items,
  segments,
  onEvidence,
}: {
  items: SummaryItem[];
  segments: TranscriptSegment[];
  onEvidence: (segmentId: string) => void;
}) {
  const layout = useMemo(
    () => layoutMinutesFlow(items, segments),
    [items, segments],
  );
  const frame = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const update = () => setAvailable(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [layout.groups.length > 0]);

  if (!layout.groups.length)
    return (
      <div className="panel-empty summary-empty">
        <span className="panel-empty-icon">
          <Icon name="sparkles" size={28} />
        </span>
        <h3>{FLOW_EMPTY_TEXT}</h3>
      </div>
    );

  const fit = available > 0 ? Math.min(1, available / layout.width) : 1;
  const scale = zoom === "fit" ? fit : zoom;
  const step = (direction: 1 | -1) => {
    const next =
      direction > 0
        ? ZOOM_STEPS.find((value) => value > scale + 0.001)
        : ZOOM_STEPS.toReversed().find((value) => value < scale - 0.001);
    if (next) setZoom(next);
  };
  const labels = layout.edges.filter((edge) => edge.label);
  return (
    <div className="flow-view">
      <div className="flow-toolbar">
        <span className="flow-legend">{FLOW_LEGEND}</span>
        <div className="flow-zoom" role="group" aria-label="흐름도 확대/축소">
          <button
            className="icon-button"
            title="축소"
            disabled={scale <= ZOOM_STEPS[0] + 0.001}
            onClick={() => step(-1)}
          >
            −
          </button>
          <button
            className={zoom === "fit" ? "selected" : ""}
            title="패널 너비에 맞춤"
            onClick={() => setZoom("fit")}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            className="icon-button"
            title="확대"
            disabled={scale >= ZOOM_STEPS.at(-1)! - 0.001}
            onClick={() => step(1)}
          >
            +
          </button>
        </div>
      </div>
      <div className="flow-frame" ref={frame}>
        <svg
          className="flow-svg"
          width={Math.round(layout.width * scale)}
          height={Math.round(layout.height * scale)}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label="주제별 흐름도"
        >
          {layout.groups.map((group) =>
            group.topic ? null : (
              <g className="flow-node flow-header flow-other" key={group.id}>
                <rect
                  className="flow-box"
                  x={group.x}
                  y={group.y}
                  width={group.width}
                  height={34}
                  rx={7}
                />
                <text className="flow-kind" x={group.x + 12} y={group.y + 22}>
                  {FLOW_OTHER_LABEL}
                </text>
                <text
                  className="flow-header-title"
                  x={group.x + 12 + textWidth(FLOW_OTHER_LABEL, 10) + 12}
                  y={group.y + 22}
                >
                  {FLOW_OTHER_TITLE}
                </text>
              </g>
            ),
          )}
          {layout.edges.map((edge) => (
            <FlowEdgeView edge={edge} key={edge.id} />
          ))}
          {layout.groups.flatMap((group) => [
            ...(group.topic ? [group.topic] : []),
            ...group.nodes,
          ]).map((node) => (
            <FlowNodeView node={node} key={node.id} onEvidence={onEvidence} />
          ))}
          {labels.map((edge) => (
            <g className="flow-edge-label" key={`label-${edge.id}`}>
              <rect
                x={edge.label!.x - edge.label!.width / 2}
                y={edge.label!.y - 8}
                width={edge.label!.width}
                height={16}
                rx={4}
              />
              <text x={edge.label!.x} y={edge.label!.y + 3.5}>
                {edge.label!.text}
              </text>
            </g>
          ))}
        </svg>
      </div>
    </div>
  );
}
