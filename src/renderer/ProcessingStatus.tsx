import { useEffect, useState } from "react";
import type { MeetingProcessing } from "../shared/contracts";
import {
  processingView,
  type AttachmentProgress,
  type ProcessingStep,
  type WaitingFor,
} from "../shared/processing";
import { Icon } from "./icons";
import "./processing.css";

const steps: { key: ProcessingStep; label: string }[] = [
  { key: "audio", label: "오디오 저장" },
  { key: "speech", label: "음성 인식" },
  { key: "minutes", label: "회의록 정리" },
];

/** Shows which step an attached or stored recording is in, with seconds that keep counting. */
export function ProcessingStatus({
  attachment,
  processing,
  waitingFor,
  withMinutes,
}: {
  attachment: AttachmentProgress | null;
  processing?: MeetingProcessing;
  waitingFor: WaitingFor;
  withMinutes: boolean;
}) {
  const [, setTick] = useState(0);
  const visible = Boolean(attachment || processing);
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setTick((old) => old + 1), 1000);
    return () => clearInterval(timer);
  }, [visible]);
  const view = processingView({
    attachment,
    processing,
    waitingFor,
    now: Date.now(),
  });
  if (!view) return null;
  const shown = steps.filter(
    ({ key }) => key !== "minutes" || withMinutes || view.step === "minutes",
  );
  const current = shown.findIndex(({ key }) => key === view.step);
  return (
    <section
      className={`processing-status ${view.active ? "" : "is-waiting"}`}
      aria-label="처리 상황"
    >
      <div className="processing-line">
        <strong>{view.title}</strong>
        <span className="processing-detail" title={view.detail}>
          {view.detail}
        </span>
        <ol className="processing-steps" aria-label="처리 단계">
          {shown.map(({ key, label }, index) => (
            <li
              key={key}
              className={
                index < current ? "done" : index === current ? "current" : ""
              }
              aria-current={index === current ? "step" : undefined}
            >
              {index < current ? <Icon name="check" size={11} /> : <i />}
              {label}
            </li>
          ))}
        </ol>
      </div>
      <div
        className={`processing-bar ${view.percent === null ? "indeterminate" : ""}`}
        role="progressbar"
        aria-label={view.title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={view.percent ?? undefined}
      >
        {/* A new element per step: the bar must not shrink from the previous one. */}
        <i
          key={`${view.step}-${view.percent === null}`}
          style={
            view.percent === null ? undefined : { width: `${view.percent}%` }
          }
        />
      </div>
    </section>
  );
}
