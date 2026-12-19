import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";

export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 8000;
export const CHUNK_SAMPLES = 60 * SAMPLE_RATE;
export function wavHeader(samples: number): Buffer {
  const b = Buffer.alloc(44);
  b.write("RIFF");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SAMPLE_RATE, 24);
  b.writeUInt32LE(SAMPLE_RATE * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}
export function writeAll(fd: number, bytes: Uint8Array, position: number) {
  let done = 0;
  while (done < bytes.length) {
    const n = writeSync(fd, bytes, done, bytes.length - done, position + done);
    if (!n) throw new Error("녹음 파일을 저장하지 못했습니다.");
    done += n;
  }
}
export function readPcm(path: string, offset: number, samples: number): Buffer {
  const fd = openSync(path, "r");
  const out = Buffer.alloc(samples * 2);
  let done = 0;
  try {
    while (done < out.length) {
      const n = readSync(
        fd,
        out,
        done,
        out.length - done,
        44 + offset * 2 + done,
      );
      if (!n) throw new Error("녹음 파일에 요청한 구간이 없습니다.");
      done += n;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}
export function sealWav(path: string, samples?: number): number {
  if (!existsSync(path)) throw new Error("녹음 파일이 없습니다.");
  const count =
    samples ?? Math.max(0, Math.floor((statSync(path).size - 44) / 2));
  const fd = openSync(path, "r+");
  try {
    ftruncateSync(fd, 44 + count * 2);
    writeAll(fd, wavHeader(count), 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return count;
}
/** 20 ms analysis window and the RMS level the planner treats as speech. */
export const SPEECH_WINDOW_SAMPLES = 320;
export const SPEECH_RMS_THRESHOLD = 0.008;
function windowRms(bytes: Buffer, start: number, count: number): number {
  let sum = 0;
  for (let j = 0; j < count; j++) {
    const x = bytes.readInt16LE((start + j) * 2) / 32768;
    sum += x * x;
  }
  return Math.sqrt(sum / count);
}
/**
 * Conservative "is there anything worth sending" check over PCM16 mono.
 * Defaults: at least 5 windows (100 ms in total, not necessarily contiguous) at or
 * above half the planner's speech level (RMS 0.004, about -48 dBFS). Errs on sending.
 */
export function hasSpeechEnergy(
  pcm: Uint8Array,
  threshold = SPEECH_RMS_THRESHOLD / 2,
  minimumWindows = 5,
): boolean {
  const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength - (pcm.byteLength % 2));
  const samples = bytes.length / 2;
  let active = 0;
  for (let i = 0; i < samples; i += SPEECH_WINDOW_SAMPLES) {
    const n = Math.min(SPEECH_WINDOW_SAMPLES, samples - i);
    if (windowRms(bytes, i, n) >= threshold && ++active >= minimumWindows)
      return true;
  }
  return false;
}
/** Deterministic 20ms energy VAD. Audio is NEVER removed from the archive. */
export class UnitPlanner {
  boundary: number;
  private silence = 0;
  private speech = false;
  constructor(start = 0) {
    this.boundary = start;
  }
  push(
    pcm: Uint8Array,
    start: number,
  ): { start: number; end: number; forced: boolean }[] {
    const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const cuts: { start: number; end: number; forced: boolean }[] = [];
    for (let i = 0; i < bytes.length / 2; i += SPEECH_WINDOW_SAMPLES) {
      const n = Math.min(SPEECH_WINDOW_SAMPLES, bytes.length / 2 - i);
      if (windowRms(bytes, i, n) >= SPEECH_RMS_THRESHOLD) {
        this.speech = true;
        this.silence = 0;
      } else this.silence += n;
      const end = start + i + n;
      const forced = end - this.boundary >= 20 * SAMPLE_RATE;
      if (forced || (this.speech && this.silence >= 0.8 * SAMPLE_RATE)) {
        cuts.push({ start: this.boundary, end, forced });
        this.boundary = end;
        this.speech = false;
        this.silence = 0;
      }
    }
    return cuts;
  }
}
