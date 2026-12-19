import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";

/** Half-open sample ranges relative to the unchanged 16 kHz input WAV. */
export interface SpeechRange {
  start_sample: number;
  end_sample: number;
}

const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_INPUT_SAMPLES = 16000 * 120;
const SAMPLE_RATE = 16000;

function validSampleCount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_INPUT_SAMPLES;
}

/**
 * v1.9.2 speech.cpp prints API values directly: they are CENTISECONDS,
 * despite an older README example showing seconds. whisper.cpp converts
 * samples to centiseconds in whisper_vad_segments_from_probs before output.
 */
export function parseVadOutput(
  output: string,
  sampleCount: number,
): SpeechRange[] {
  if (
    !validSampleCount(sampleCount) ||
    Buffer.byteLength(output) > MAX_OUTPUT_BYTES
  )
    throw new Error("INVALID_LOCAL_VAD_RESULT");
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const header = /^Detected (\d+) speech segments:$/.exec(lines[0] ?? "");
  if (!header) throw new Error("INVALID_LOCAL_VAD_RESULT");
  const count = Number(header[1]);
  if (
    !Number.isSafeInteger(count) ||
    count > 1200 ||
    lines.length !== count + 1
  )
    throw new Error("INVALID_LOCAL_VAD_RESULT");
  const ranges: SpeechRange[] = [];
  let previousEnd = 0;
  for (let index = 0; index < count; index++) {
    const match =
      /^Speech segment (\d+): start = (\d+(?:\.\d+)?), end = (\d+(?:\.\d+)?)$/.exec(
        lines[index + 1],
      );
    if (!match || Number(match[1]) !== index)
      throw new Error("INVALID_LOCAL_VAD_RESULT");
    const start = Math.round((Number(match[2]) * SAMPLE_RATE) / 100);
    const end = Math.round((Number(match[3]) * SAMPLE_RATE) / 100);
    // Silero works in 512-sample windows; the final padded window can extend
    // beyond the WAV. Clamp that tail, but reject impossible helper output.
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < previousEnd ||
      end <= start ||
      start >= sampleCount ||
      end > sampleCount + 512
    )
      throw new Error("INVALID_LOCAL_VAD_RESULT");
    ranges.push({
      start_sample: start,
      end_sample: Math.min(end, sampleCount),
    });
    previousEnd = end;
  }
  return ranges;
}

export class LocalSpeechDetector {
  private readonly executablePath: string;
  private readonly modelPath: string;
  private readonly threads: number;
  private readonly timeoutMs: number;

  constructor(options: {
    executablePath: string;
    modelPath: string;
    threads?: number;
    timeoutMs?: number;
  }) {
    this.executablePath = options.executablePath;
    this.modelPath = options.modelPath;
    this.threads = Math.max(
      1,
      Math.min(options.threads ?? Math.max(1, availableParallelism() - 2), 4),
    );
    this.timeoutMs = options.timeoutMs ?? 30000;
  }

  async detectSpeech(
    wavPath: string,
    sampleCount: number,
    signal?: AbortSignal,
  ): Promise<SpeechRange[]> {
    if (signal?.aborted) throw new Error("STT_CANCELLED");
    if (!validSampleCount(sampleCount))
      throw new Error("INVALID_LOCAL_VAD_INPUT");
    if (!existsSync(this.executablePath))
      throw new Error("LOCAL_VAD_NOT_INSTALLED");
    if (!existsSync(this.modelPath))
      throw new Error("LOCAL_VAD_MODEL_NOT_INSTALLED");
    await this.validateWav(wavPath, sampleCount);
    if (signal?.aborted) throw new Error("STT_CANCELLED");
    const args = [
      "--vad-model",
      this.modelPath,
      "--file",
      wavPath,
      "--threads",
      String(this.threads),
      "--no-prints",
      // Conservative values retain short answers and softer speech. This only
      // identifies ranges; the helper never rewrites or concatenates the WAV.
      "--vad-threshold",
      "0.35",
      "--vad-min-speech-duration-ms",
      "100",
      "--vad-min-silence-duration-ms",
      "200",
      "--vad-speech-pad-ms",
      "150",
      "--vad-samples-overlap",
      "0",
    ];
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.executablePath, args, {
        cwd: dirname(this.executablePath),
        windowsHide: true,
        shell: false,
        // Backend/path diagnostics are discarded. Only bounded range metadata
        // is consumed in memory; neither stream is logged or persisted.
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let reason: string | undefined;
      const stop = (code: string) => {
        reason ??= code;
        child.kill();
      };
      const cancel = () => stop("STT_CANCELLED");
      const timer = setTimeout(() => stop("LOCAL_VAD_TIMEOUT"), this.timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      child.stdout!.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          stop("LOCAL_VAD_OUTPUT_TOO_LARGE");
          return;
        }
        if (!reason) chunks.push(chunk);
      });
      child.once("error", () => {
        cleanup();
        reject(new Error("LOCAL_VAD_START_FAILED"));
      });
      child.once("close", (code) => {
        cleanup();
        if (reason) reject(new Error(reason));
        else if (code !== 0) reject(new Error("LOCAL_VAD_FAILED"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    if (signal?.aborted) throw new Error("STT_CANCELLED");
    return parseVadOutput(output, sampleCount);
  }

  private async validateWav(path: string, sampleCount: number): Promise<void> {
    // The transcriber writes a canonical PCM WAV. Verify its format and length
    // so native timestamps cannot silently refer to a differently sampled file.
    let handle;
    try {
      handle = await open(path, "r");
      const header = Buffer.alloc(44);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (
        bytesRead !== 44 ||
        header.toString("ascii", 0, 4) !== "RIFF" ||
        header.readUInt32LE(4) !== 36 + sampleCount * 2 ||
        header.toString("ascii", 8, 16) !== "WAVEfmt " ||
        header.readUInt32LE(16) !== 16 ||
        header.readUInt16LE(20) !== 1 ||
        header.readUInt16LE(22) !== 1 ||
        header.readUInt32LE(24) !== SAMPLE_RATE ||
        header.readUInt32LE(28) !== SAMPLE_RATE * 2 ||
        header.readUInt16LE(32) !== 2 ||
        header.readUInt16LE(34) !== 16 ||
        header.toString("ascii", 36, 40) !== "data" ||
        header.readUInt32LE(40) !== sampleCount * 2 ||
        (await handle.stat()).size !== 44 + sampleCount * 2
      )
        throw new Error("INVALID_LOCAL_VAD_INPUT");
    } catch {
      throw new Error("INVALID_LOCAL_VAD_INPUT");
    } finally {
      await handle?.close();
    }
  }
}
