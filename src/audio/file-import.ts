// Attaching an already-recorded file: decode with Chromium, convert to the same 16 kHz mono
// PCM16 the live worklet produces, and stream it to the worker in bounded blocks.
import {
  IMPORT_BLOCK_MAX_BYTES,
  IMPORT_MAX_SAMPLES,
  type MeetingDesktopBridge,
} from "../shared/contracts.ts";
import { StreamingResampler } from "./worklet.js";

export const IMPORT_SAMPLE_RATE = 16000;
export const IMPORT_BLOCK_SAMPLES = IMPORT_BLOCK_MAX_BYTES / 2;
/** The whole file and its decoded PCM are held in memory, so very large files are refused. */
export const IMPORT_MAX_FILE_BYTES = 1024 ** 3;
export const AUDIO_FILE_ACCEPT =
  "audio/*,video/webm,video/mp4,.wav,.mp3,.m4a,.aac,.mp4,.ogg,.oga,.opus,.flac,.webm";

export interface DecodedAudio {
  /** Planar channels at IMPORT_SAMPLE_RATE. */
  channels: Float32Array[];
  length: number;
}
export interface ImportProgress {
  phase: "decoding" | "uploading" | "finishing";
  /** Overall 0..1 across all files, weighted by file size. */
  fraction: number;
  /** 1-based position of the current file in the (sorted) order. */
  fileIndex: number;
  fileCount: number;
  fileName: string;
}
/** Silence inserted between consecutive files so the VAD always cuts a unit there. */
export const FILE_GAP_SAMPLES = IMPORT_SAMPLE_RATE;
type NamedBlob = Blob & { readonly name: string };

const collator = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });
/** Natural order by file name: "회의_2" before "회의_10". */
export function naturalSort<T extends { name: string }>(files: Iterable<T>): T[] {
  return [...files].sort((a, b) => collator.compare(a.name, b.name));
}
type ImportBridge = Pick<
  MeetingDesktopBridge,
  "startImport" | "importPcm" | "finishImport" | "cancelImport"
>;

/** Averages channels and converts [start, end) to PCM16 exactly like the live worklet. */
export function toPcm16(
  channels: Float32Array[],
  start: number,
  end: number,
): ArrayBuffer {
  const out = new Int16Array(end - start);
  const count = channels.length || 1;
  for (let i = start; i < end; i++) {
    let sample = 0;
    for (const channel of channels) sample += channel[i] || 0;
    sample /= count;
    const clipped = Number.isFinite(sample)
      ? Math.max(-1, Math.min(1, sample))
      : 0;
    out[i - start] = Math.round(
      clipped < 0 ? clipped * 32768 : clipped * 32767,
    );
  }
  return out.buffer;
}

/** Fallback when the decoder did not already resample to 16 kHz. */
export function resampleTo16k(
  channels: Float32Array[],
  sampleRate: number,
): DecodedAudio {
  const length = channels[0]?.length ?? 0;
  const output = new Float32Array(
    Math.floor((length * IMPORT_SAMPLE_RATE) / sampleRate),
  );
  let written = 0;
  const resampler = new StreamingResampler(
    sampleRate,
    IMPORT_SAMPLE_RATE,
    (value) => {
      if (written < output.length) output[written++] = value;
    },
  );
  const block = new Float32Array(4096);
  for (let start = 0; start < length; start += block.length) {
    const end = Math.min(length, start + block.length);
    for (let i = start; i < end; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] || 0;
      block[i - start] = sample / (channels.length || 1);
    }
    resampler.push(block.subarray(0, end - start));
  }
  resampler.finish();
  return { channels: [output.subarray(0, written)], length: written };
}

/** Decodes with Chromium; decodeAudioData resamples to the context's 16 kHz rate. */
export async function decodeAudioFile(file: Blob): Promise<DecodedAudio> {
  const bytes = await file.arrayBuffer();
  const context = new OfflineAudioContext(1, 1, IMPORT_SAMPLE_RATE);
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(bytes);
  } catch {
    throw new Error(
      "오디오 파일을 읽지 못했습니다. WAV, MP3, M4A, OGG, WEBM, FLAC 형식인지 확인하세요.",
    );
  }
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) =>
    decoded.getChannelData(i),
  );
  return decoded.sampleRate === IMPORT_SAMPLE_RATE
    ? { channels, length: decoded.length }
    : resampleTo16k(channels, decoded.sampleRate);
}

export class ImportCancelled extends Error {
  constructor() {
    super("오디오 파일 첨부를 취소했습니다.");
  }
}

/**
 * Decodes the files one at a time in natural name order and feeds them back to back into
 * ONE import session for `meetingId`, so the meeting completes once. Only one decoded file
 * is held in memory at a time. On cancel or any failure (including a file that cannot be
 * decoded) after the session opened, the worker discards the whole partial import.
 */
export async function importAudioFiles(options: {
  files: Iterable<NamedBlob>;
  meetingId: string;
  bridge: ImportBridge;
  signal: AbortSignal;
  onProgress?: (progress: ImportProgress) => void;
  decode?: (file: Blob) => Promise<DecodedAudio>;
}): Promise<{ samples: number; files: number }> {
  const { meetingId, bridge, signal, onProgress } = options;
  const files = naturalSort(options.files);
  if (!files.length) throw new Error("첨부할 오디오 파일을 선택하세요.");
  for (const file of files) {
    if (file.size > IMPORT_MAX_FILE_BYTES)
      throw new Error(
        `'${file.name}' 파일이 너무 큽니다. 파일마다 1GB 이하만 첨부할 수 있습니다.`,
      );
    if (!file.size) throw new Error(`'${file.name}' 파일이 비어 있습니다.`);
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const decode = options.decode ?? decodeAudioFile;
  let streamId: string | null = null;
  let samples = 0;
  let doneBytes = 0;
  try {
    for (const [index, file] of files.entries()) {
      const progress = (
        phase: ImportProgress["phase"],
        within: number,
      ): ImportProgress => ({
        phase,
        fraction: Math.min(1, (doneBytes + file.size * within) / totalBytes),
        fileIndex: index + 1,
        fileCount: files.length,
        fileName: file.name,
      });
      if (signal.aborted) throw new ImportCancelled();
      onProgress?.(progress("decoding", 0));
      let audio: DecodedAudio;
      try {
        audio = await decode(file);
      } catch {
        throw new Error(
          `'${file.name}' 파일을 읽지 못했습니다. WAV, MP3, M4A, OGG, WEBM, FLAC 형식인지 확인하세요.`,
        );
      }
      if (signal.aborted) throw new ImportCancelled();
      if (!audio.length)
        throw new Error(`'${file.name}' 파일에서 오디오를 찾지 못했습니다.`);
      const gap = index ? FILE_GAP_SAMPLES : 0;
      if (samples + gap + audio.length > IMPORT_MAX_SAMPLES)
        throw new Error(
          "오디오 파일이 너무 깁니다. 한 번에 합계 10시간까지 첨부할 수 있습니다.",
        );
      streamId ??= (await bridge.startImport(meetingId)).stream_id;
      if (gap) {
        await bridge.importPcm(streamId, new ArrayBuffer(gap * 2));
        samples += gap;
      }
      for (let start = 0; start < audio.length; start += IMPORT_BLOCK_SAMPLES) {
        if (signal.aborted) throw new ImportCancelled();
        onProgress?.(progress("uploading", start / audio.length));
        const end = Math.min(audio.length, start + IMPORT_BLOCK_SAMPLES);
        await bridge.importPcm(streamId, toPcm16(audio.channels, start, end));
      }
      samples += audio.length;
      doneBytes += file.size;
    }
    if (signal.aborted) throw new ImportCancelled();
    const last = files.at(-1)!;
    onProgress?.({
      phase: "finishing",
      fraction: 1,
      fileIndex: files.length,
      fileCount: files.length,
      fileName: last.name,
    });
    await bridge.finishImport(streamId!);
  } catch (error) {
    if (streamId) await bridge.cancelImport(streamId).catch(() => {});
    throw error;
  }
  return { samples, files: files.length };
}
