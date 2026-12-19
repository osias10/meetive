import { join } from "node:path";
import type { SttRequest, SttResult } from "../shared/contracts.ts";
import { LocalComputeManager, type LocalExecution } from "./compute.ts";
import { LocalTranscriber } from "./local.ts";
import {
  NATIVE_MANIFEST,
  VAD_MANIFEST,
  type LocalModelArtifact,
} from "./manifest.ts";

export const gpuFallbackError = (error: unknown): boolean =>
  error instanceof Error &&
  /^(?:LOCAL_ENGINE_(?:START_FAILED|EXIT_[A-Z0-9_-]+)|LOCAL_STT_TIMEOUT|INVALID_LOCAL_STT_RESULT|LOCAL_GPU_NOT_USED)$/.test(
    error.message,
  );

/** A failed GPU attempt never commits data. CPU receives the same request, model and PCM exactly once. */
export async function runLocalRecognition(options: {
  compute: LocalComputeManager;
  nativeDirectory: string;
  modelPath: string;
  model: Pick<LocalModelArtifact, "id" | "revision">;
  temporaryDirectory: string;
  request: SttRequest;
  pcm: Uint8Array;
  signal?: AbortSignal;
  onFallback?: () => void;
  create?: (
    options: ConstructorParameters<typeof LocalTranscriber>[0],
  ) => Pick<LocalTranscriber, "transcribe">;
}): Promise<{ result: SttResult; execution: LocalExecution }> {
  const execution = options.compute.execution();
  const attempt = (target: LocalExecution) => {
    const create = options.create ?? ((config) => new LocalTranscriber(config));
    return create({
      executablePath: target.executablePath,
      gpuDevice: target.device?.index,
      gpuDeviceId: target.device?.id,
      modelPath: options.modelPath,
      model: options.model,
      temporaryDirectory: options.temporaryDirectory,
      // The small VAD always stays in the verified CPU runtime.
      vadExecutablePath: join(
        options.nativeDirectory,
        NATIVE_MANIFEST.vadExecutable,
      ),
      vadModelPath: join(options.nativeDirectory, VAD_MANIFEST.filename),
    }).transcribe(options.request, options.pcm, options.signal);
  };
  options.signal?.throwIfAborted();
  try {
    return { result: await attempt(execution), execution };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (execution.backend !== "vulkan" || !gpuFallbackError(error)) throw error;
    options.compute.gpuFailed();
    options.onFallback?.();
    const cpu = options.compute.execution(true);
    return { result: await attempt(cpu), execution: cpu };
  }
}
