import type { MeetingProcessing } from "./contracts.ts";

/** Position in a recording: 02:05, 1:02:05. */
export function timeLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
/** Length of a wait: 35초, 2분 5초, 1시간 3분. */
export function durationLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `${seconds}초`;
  if (minutes < 60)
    return `${minutes}분${seconds % 60 ? ` ${seconds % 60}초` : ""}`;
  return `${Math.floor(minutes / 60)}시간${minutes % 60 ? ` ${minutes % 60}분` : ""}`;
}
/** Rounded up to whole minutes, because an estimate is not exact to the second. */
export function remainingLabel(milliseconds: number): string {
  const minutes = Math.ceil(milliseconds / 60_000);
  return minutes <= 1
    ? "1분 이내 완료 예상"
    : `약 ${durationLabel(minutes * 60_000)} 남음`;
}

/** An attached file on its way into the meeting. */
export interface AttachmentProgress {
  phase: "preparing" | "decoding" | "uploading" | "finishing" | "cancelling";
  fraction: number;
  fileIndex: number;
  fileCount: number;
  fileName: string;
  startedAt: number;
}
/** Why stored speech is not being recognized at the moment. */
export type WaitingFor =
  "setup" | "model" | "device" | "recording" | "stored" | null;
const waitingText: Record<NonNullable<WaitingFor>, string> = {
  setup: "음성 인식 설정을 마치면 시작해요",
  model: "모델 설치가 끝나면 시작해요",
  device: "처리 장치 확인이 끝나면 시작해요",
  recording: "녹음 중인 다른 회의를 먼저 인식하고 있어요",
  stored: "다른 회의의 현재 구간이 끝나면 시작해요",
};
export type ProcessingStep = "audio" | "speech" | "minutes";
export interface ProcessingView {
  step: ProcessingStep;
  title: string;
  detail: string;
  /** Null when the amount of work is unknown. */
  percent: number | null;
  /** False while the step only waits for its turn. */
  active: boolean;
}

const elapsed = (startedAt: number | null, now: number) =>
  startedAt === null ? null : `${durationLabel(now - startedAt)} 경과`;
const join = (...parts: (string | null | false)[]) =>
  parts.filter(Boolean).join(" · ");
/** Never 100% before the work is over. */
const percentOf = (done: number, total: number) =>
  total > 0 ? Math.min(99, Math.floor((done / total) * 100)) : 0;

export function speechPercent(
  speech: NonNullable<MeetingProcessing["speech"]>,
): number {
  return percentOf(speech.done_samples, speech.total_samples);
}

/** What is happening to a meeting that is not being recorded, or null for nothing. */
export function processingView(input: {
  attachment?: AttachmentProgress | null;
  processing?: MeetingProcessing;
  waitingFor: WaitingFor;
  now: number;
}): ProcessingView | null {
  const { attachment, processing, now } = input;
  if (attachment) {
    const percent = percentOf(attachment.fraction, 1);
    const base = {
      step: "audio" as const,
      active: true,
      detail: join(
        attachment.fileCount > 1 &&
          `파일 ${attachment.fileIndex}/${attachment.fileCount}`,
        attachment.fileName,
        elapsed(attachment.startedAt, now),
      ),
    };
    switch (attachment.phase) {
      case "uploading":
        return { ...base, title: `오디오 저장 중 · ${percent}%`, percent };
      case "decoding":
        // Decoding one file reports nothing until it is complete.
        return { ...base, title: "파일 읽는 중", percent: percent || null };
      default:
        return {
          ...base,
          title: {
            preparing: "파일 준비 중",
            finishing: "첨부 마무리 중",
            cancelling: "첨부 취소 중",
          }[attachment.phase],
          percent: null,
        };
    }
  }
  if (processing?.speech) {
    const { speech } = processing;
    const percent = speechPercent(speech);
    const amount = `${timeLabel(speech.done_samples / 16)} / ${timeLabel(speech.total_samples / 16)} 처리`;
    if (speech.state === "waiting")
      return {
        step: "speech",
        title: "음성 인식 대기 중",
        detail: join(
          amount,
          input.waitingFor ? waitingText[input.waitingFor] : "곧 시작해요",
        ),
        percent,
        active: false,
      };
    return {
      step: "speech",
      title: `${speech.state === "retrying" ? "음성 인식 다시 시도 중" : "음성 인식 중"} · ${percent}%`,
      detail: join(
        amount,
        elapsed(speech.started_at, now),
        speech.remaining_ms !== null && remainingLabel(speech.remaining_ms),
      ),
      percent,
      active: true,
    };
  }
  if (processing?.minutes) {
    const { minutes } = processing;
    const percent = percentOf(minutes.fraction, 1);
    return {
      step: "minutes",
      title: join(
        minutes.state === "retrying"
          ? "회의록 정리 다시 시도 중"
          : "회의록 정리 중",
        percent > 0 && `${percent}%`,
      ),
      detail: join(
        elapsed(minutes.started_at, now),
        minutes.state === "waiting" && "다음 차례를 기다리고 있어요",
      ),
      percent: percent || null,
      active: true,
    };
  }
  return null;
}
