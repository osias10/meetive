import type { SttRequest, SttResult } from "../shared/contracts.ts";
export interface Transcriber {
  transcribe(
    request: SttRequest,
    pcm: Uint8Array,
    signal?: AbortSignal,
  ): Promise<SttResult>;
}
export { LocalTranscriber } from "./local.ts";
export { RemoteTranscriber, SummaryClient, inferenceUrl } from "./remote.ts";
export type { ServerConfig } from "./remote.ts";
export { VllmSummaryClient, SummaryInferenceError, normalizeVllmUrl } from "./vllm.ts";
export type { VllmConfig } from "./vllm.ts";
