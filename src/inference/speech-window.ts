import type { SttRequest } from "../shared/contracts.ts";
import type { SpeechRange } from "./vad.ts";

/** Keep a continuous slice: internal pauses are never removed or time-compressed. */
export function speechInputWindow(
  request: SttRequest,
  ranges: readonly SpeechRange[],
): { start_sample: number; end_sample: number } | null {
  const ownedStart = request.owned_start_sample - request.input_start_sample;
  const ownedEnd = request.owned_end_sample - request.input_start_sample;
  if (
    !ranges.some(
      (range) => range.start_sample < ownedEnd && range.end_sample > ownedStart,
    )
  )
    return null;
  const padding = 3200; // 200ms beyond the detector's padding protects initial/final consonants.
  const first = Math.min(...ranges.map((range) => range.start_sample));
  const last = Math.max(...ranges.map((range) => range.end_sample));
  // Keep ordinary short pauses intact. Even shaving tens of milliseconds can
  // perturb Whisper's wording without removing a meaningful stretch of silence.
  const minimumSilence = 16000;
  return {
    start_sample: first >= minimumSilence ? Math.max(0, first - padding) : 0,
    end_sample:
      request.sample_count - last >= minimumSilence
        ? Math.min(request.sample_count, last + padding)
        : request.sample_count,
  };
}
