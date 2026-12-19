import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SttRequest, SttResult, SttSegment } from "../shared/contracts.ts";
import {
  MODEL_CATALOG,
  MODEL_MANIFEST,
  NATIVE_MANIFEST,
  VAD_MANIFEST,
  type LocalModelArtifact,
} from "./manifest.ts";
import { validateSttRequest, validateSttResult } from "./validation.ts";
import { LocalSpeechDetector } from "./vad.ts";
import { speechInputWindow } from "./speech-window.ts";

export function pcmToWav(pcm: Uint8Array): Buffer {
  if (
    !pcm.byteLength ||
    pcm.byteLength % 2 !== 0 ||
    pcm.byteLength > 16000 * 120 * 2
  )
    throw new Error("INVALID_PCM");
  const output = Buffer.allocUnsafe(44 + pcm.byteLength);
  output.write("RIFF", 0);
  output.writeUInt32LE(36 + pcm.byteLength, 4);
  output.write("WAVEfmt ", 8);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(16000, 24);
  output.writeUInt32LE(32000, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36);
  output.writeUInt32LE(pcm.byteLength, 40);
  output.set(pcm, 44);
  return output;
}

interface WhisperPart {
  text: string;
  offsets: { from: number; to: number };
  tokens?: WhisperPart[];
}
function isPart(value: unknown): value is WhisperPart {
  if (!value || typeof value !== "object") return false;
  const part = value as WhisperPart;
  return (
    typeof part.text === "string" &&
    part.offsets !== null &&
    typeof part.offsets === "object" &&
    Number.isFinite(part.offsets.from) &&
    Number.isFinite(part.offsets.to) &&
    part.offsets.to >= part.offsets.from
  );
}

// whisper.cpp JSON can include timestamp/control tokens in both part and token text.
// Strip them only from usable transcript text; raw_segments remains an exact text archive.
function transcriptText(text: string): string {
  return text.replace(/\[_TT_\d+\]|\[_BEG_\]|<\|[^<>]*\|>/g, "");
}

/** CLI offsets are milliseconds relative to the input WAV; ownership is in absolute samples. */
export function normalizeWhisperJson(
  value: unknown,
  request: SttRequest,
  model: Pick<LocalModelArtifact, "id" | "revision"> = MODEL_MANIFEST,
): SttResult {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { transcription?: unknown }).transcription)
  )
    throw new Error("INVALID_LOCAL_STT_RESULT");
  const parts = (value as { transcription: unknown[] }).transcription;
  const segments: SttSegment[] = [];
  const rawSegments: SttSegment[] = [];
  for (const part of parts) {
    if (!isPart(part)) throw new Error("INVALID_LOCAL_STT_RESULT");
    const from =
      request.input_start_sample + Math.round(part.offsets.from * 16);
    const to = request.input_start_sample + Math.round(part.offsets.to * 16);
    const rawStart = Math.max(request.input_start_sample, from);
    const rawEnd = Math.min(
      request.input_start_sample + request.sample_count,
      to,
    );
    if (part.text.trim() && rawEnd > rawStart)
      rawSegments.push({
        start_sample: rawStart,
        end_sample: rawEnd,
        text: part.text,
        // CLI timestamp resolution is not a measurement of alignment accuracy.
        timing_precision_ms: 1000,
        ...(from < request.owned_start_sample || to > request.owned_end_sample
          ? { needs_review: true }
          : {}),
      });
    if (
      to <= request.owned_start_sample ||
      from >= request.owned_end_sample ||
      !part.text.trim()
    )
      continue;
    const crossing =
      from < request.owned_start_sample || to > request.owned_end_sample;
    let text = transcriptText(part.text).trim();
    let start = Math.max(from, request.owned_start_sample);
    let end = Math.min(to, request.owned_end_sample);
    if (crossing && Array.isArray(part.tokens)) {
      let malformed = false;
      let joined = "";
      const lexical: { token: WhisperPart; begin: number; end: number }[] = [];
      for (const candidate of part.tokens as unknown[]) {
        if (
          !candidate ||
          typeof candidate !== "object" ||
          typeof (candidate as WhisperPart).text !== "string"
        ) {
          malformed = true;
          continue;
        }
        const token = {
          ...(candidate as WhisperPart),
          text: transcriptText((candidate as WhisperPart).text),
        };
        const begin = joined.length;
        joined += token.text;
        if (token.text.trim())
          lexical.push({ token, begin, end: joined.length });
      }
      // Missing, zero-duration or disordered token times cannot safely place a
      // Korean byte/subword token at a cut. Keep the whole overlapping phrase
      // in those cases; the crossing flag asks the user to review it.
      const usable =
        !malformed &&
        lexical.length > 0 &&
        joined.trim() === text &&
        !joined.includes("\uFFFD") &&
        lexical.every(
          ({ token }, index) =>
            isPart(token) &&
            token.offsets.from >= 0 &&
            token.offsets.to > token.offsets.from &&
            token.offsets.to * 16 <= request.sample_count &&
            (index === 0 ||
              token.offsets.from >= lexical[index - 1].token.offsets.from),
        );
      if (usable) {
        const owned = lexical.filter(
          ({ token }) =>
            request.input_start_sample + token.offsets.to * 16 >
              request.owned_start_sample &&
            request.input_start_sample + token.offsets.from * 16 <
              request.owned_end_sample,
        );
        // With complete, usable token timing these are clearly context words.
        if (!owned.length) continue;
        let begin = owned[0].begin;
        let finish = owned.at(-1)!.end;
        // Do not cut an eojeol in the middle of its BPE tokens. Boundary words
        // may recur in the neighboring unit; never deduplicate genuine speech.
        while (begin < finish && /\s/u.test(joined[begin])) begin++;
        while (finish > begin && /\s/u.test(joined[finish - 1])) finish--;
        while (begin > 0 && !/\s/u.test(joined[begin - 1])) begin--;
        while (finish < joined.length && !/\s/u.test(joined[finish])) finish++;
        const retainedText = joined.slice(begin, finish).trim();
        const retained = lexical.filter(
          (entry) => entry.end > begin && entry.begin < finish,
        );
        const retainedStart = Math.max(
          start,
          request.input_start_sample +
            Math.round(
              Math.min(...retained.map(({ token }) => token.offsets.from)) * 16,
            ),
        );
        const retainedEnd = Math.min(
          end,
          request.input_start_sample +
            Math.round(
              Math.max(...retained.map(({ token }) => token.offsets.to)) * 16,
            ),
        );
        if (retainedText && retainedEnd > retainedStart) {
          text = retainedText;
          start = retainedStart;
          end = retainedEnd;
        }
      }
    }
    if (text && end > start)
      segments.push({
        start_sample: start,
        end_sample: end,
        text,
        timing_precision_ms: 1000,
        ...(crossing ? { needs_review: true } : {}),
      });
  }
  return validateSttResult(
    {
      type: "result",
      job_id: request.job_id,
      attempt_generation: request.attempt_generation,
      segments,
      raw_segments: rawSegments,
      model_info: {
        engine: `whisper.cpp/${NATIVE_MANIFEST.version}/cpu`,
        model: model.id,
        revision: model.revision,
      },
    },
    request,
  );
}

export class LocalTranscriber {
  private readonly executablePath: string;
  private readonly modelPath: string;
  private readonly model: Pick<LocalModelArtifact, "id" | "revision">;
  private readonly temporaryDirectory: string;
  private readonly threads: number;
  private readonly timeoutMs: number;
  private readonly speechDetector: LocalSpeechDetector;
  private readonly gpuDevice: number | undefined;
  private readonly gpuDeviceId: string | undefined;
  private busy = false;

  constructor(options: {
    executablePath: string;
    modelPath: string;
    model?: Pick<LocalModelArtifact, "id" | "revision">;
    temporaryDirectory?: string;
    threads?: number;
    timeoutMs?: number;
    vadExecutablePath?: string;
    vadModelPath?: string;
    /** Vulkan backend index resolved from a stable device identity by the worker. */
    gpuDevice?: number;
    /** Native inference checks this UUID again before allocating model buffers. */
    gpuDeviceId?: string;
  }) {
    this.executablePath = options.executablePath;
    this.modelPath = options.modelPath;
    this.model =
      options.model ??
      MODEL_CATALOG.find(
        (model) => model.filename === basename(options.modelPath),
      ) ??
      MODEL_MANIFEST;
    this.temporaryDirectory =
      options.temporaryDirectory ?? join(tmpdir(), "meetive-inference");
    this.threads = Math.max(
      1,
      Math.min(options.threads ?? Math.max(1, availableParallelism() - 2), 8),
    );
    this.timeoutMs = options.timeoutMs ?? 180000;
    if (
      options.gpuDevice !== undefined &&
      (!Number.isInteger(options.gpuDevice) ||
        options.gpuDevice < 0 ||
        options.gpuDevice > 31 ||
        !/^vk-[a-f0-9]{32}$/.test(options.gpuDeviceId ?? ""))
    )
      throw new Error("INVALID_LOCAL_GPU_DEVICE");
    this.gpuDevice = options.gpuDevice;
    this.gpuDeviceId = options.gpuDeviceId;
    this.speechDetector = new LocalSpeechDetector({
      executablePath:
        options.vadExecutablePath ??
        join(dirname(this.executablePath), NATIVE_MANIFEST.vadExecutable),
      modelPath:
        options.vadModelPath ??
        join(dirname(this.executablePath), VAD_MANIFEST.filename),
      threads: this.threads,
      timeoutMs: Math.min(this.timeoutMs, 30000),
    });
  }

  async transcribe(
    request: SttRequest,
    pcm: Uint8Array,
    signal?: AbortSignal,
  ): Promise<SttResult> {
    validateSttRequest(request, pcm);
    signal?.throwIfAborted();
    if (this.busy) throw new Error("LOCAL_ENGINE_BUSY");
    if (!existsSync(this.executablePath))
      throw new Error("LOCAL_ENGINE_NOT_INSTALLED");
    if (!existsSync(this.modelPath))
      throw new Error("LOCAL_MODEL_NOT_INSTALLED");
    this.busy = true;
    let directory: string | undefined;
    try {
      await mkdir(this.temporaryDirectory, { recursive: true });
      directory = await mkdtemp(join(this.temporaryDirectory, "request-"));
      const wavPath = join(directory, "audio.wav");
      const resultPrefix = join(directory, "result");
      await writeFile(wavPath, pcmToWav(pcm), { mode: 0o600 });
      signal?.throwIfAborted();
      const speech = await this.speechDetector.detectSpeech(
        wavPath,
        request.sample_count,
        signal,
      );
      signal?.throwIfAborted();
      const window = speechInputWindow(request, speech);
      const beamSize = request.purpose === "final" ? 5 : 1;
      const info = {
        engine: `whisper.cpp/${NATIVE_MANIFEST.version}/${this.gpuDevice === undefined ? "cpu" : `vulkan:${this.gpuDevice}`}/${VAD_MANIFEST.id}/beam${beamSize}`,
        model: this.model.id,
        revision: this.model.revision,
      };
      if (!window) {
        // Completion covers this owned range; the original WAV remains in the meeting archive.
        return validateSttResult(
          {
            type: "result",
            job_id: request.job_id,
            attempt_generation: request.attempt_generation,
            segments: [],
            raw_segments: [],
            model_info: info,
          },
          request,
        );
      }
      const decodeStart = request.input_start_sample + window.start_sample;
      const decodeEnd = request.input_start_sample + window.end_sample;
      const decodeRequest: SttRequest = {
        ...request,
        input_start_sample: decodeStart,
        sample_count: window.end_sample - window.start_sample,
        owned_start_sample: Math.max(request.owned_start_sample, decodeStart),
        owned_end_sample: Math.min(request.owned_end_sample, decodeEnd),
      };
      const decodePcm = pcm.subarray(
        window.start_sample * 2,
        window.end_sample * 2,
      );
      await writeFile(wavPath, pcmToWav(decodePcm), { mode: 0o600 });
      signal?.throwIfAborted();
      const args = [
        "--model",
        this.modelPath,
        "--file",
        wavPath,
        "--language",
        "ko",
        "--threads",
        String(this.threads),
        ...(this.gpuDevice === undefined
          ? ["--no-gpu"]
          : ["--device", String(this.gpuDevice)]),
        "--no-prints",
        "--output-json-full",
        "--output-file",
        resultPrefix,
        "--beam-size",
        String(beamSize),
        "--best-of",
        "1",
        "--temperature",
        "0",
        "--no-fallback",
      ];
      if (request.glossary.length)
        args.push("--prompt", request.glossary.join(", "));
      await this.run(args, signal);
      signal?.throwIfAborted();
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(`${resultPrefix}.json`, "utf8"));
      } catch {
        throw new Error("INVALID_LOCAL_STT_RESULT");
      }
      const result = normalizeWhisperJson(parsed, decodeRequest, this.model);
      // CLI timestamps are relative to the continuous crop; normalize restores the source offsets.
      return validateSttResult({ ...result, model_info: info }, request);
    } finally {
      this.busy = false;
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  private async run(args: string[], signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const env = { ...process.env };
      // An inherited value must not affect the explicit CPU path.
      delete env.MEETIVE_VULKAN_DEVICE_UUID;
      if (this.gpuDevice !== undefined)
        env.MEETIVE_VULKAN_DEVICE_UUID = this.gpuDeviceId;
      // stdout/stderr can contain recognized speech. Neither is inherited, logged, or included in errors.
      const child = spawn(this.executablePath, args, {
        cwd: dirname(this.executablePath),
        windowsHide: true,
        stdio: "ignore",
        shell: false,
        env,
      });
      let reason: string | undefined;
      const cancel = () => {
        reason = "STT_CANCELLED";
        child.kill();
      };
      const timer = setTimeout(() => {
        reason = "LOCAL_STT_TIMEOUT";
        child.kill();
      }, this.timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      child.once("error", () => {
        cleanup();
        reject(new Error("LOCAL_ENGINE_START_FAILED"));
      });
      child.once("close", (code) => {
        cleanup();
        if (reason) reject(new Error(reason));
        else if (code !== 0)
          reject(new Error(`LOCAL_ENGINE_EXIT_${code ?? "UNKNOWN"}`));
        else resolve();
      });
    });
  }
}
