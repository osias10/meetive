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
  cancelling,
  onCancel,
}: {
  attachment: AttachmentProgress | null;
  processing?: MeetingProcessing;
  waitingFor: WaitingFor;
  withMinutes: boolean;
  /** The request to stop is on its way. */
  cancelling: boolean;
  onCancel: () => void;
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
  const stopping = cancelling || attachment?.phase === "cancelling";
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
        <button
          className="processing-cancel"
          disabled={stopping}
          onClick={onCancel}
          title={
            attachment
              ? "첨부하던 파일을 버리고 첨부 전으로 돌아갑니다"
              : "녹음과 지금까지의 결과는 남기고 처리를 멈춥니다"
          }
        >
          <Icon name="close" size={12} />
          {stopping ? "취소 중…" : attachment ? "첨부 취소" : "처리 취소"}
        </button>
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
