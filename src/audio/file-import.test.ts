import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IMPORT_BLOCK_SAMPLES,
  FILE_GAP_SAMPLES,
  ImportCancelled,
  importAudioFiles,
  naturalSort,
  resampleTo16k,
  toPcm16,
} from "./file-import.ts";
import { IMPORT_BLOCK_MAX_BYTES } from "../shared/contracts.ts";

function fakeBridge(options: { failAt?: number; onBlock?: (index: number) => void } = {}) {
  const calls: string[] = [];
  const blocks: Int16Array[] = [];
  return {
    calls,
    blocks,
    bridge: {
      startImport: async (id: string) => {
        calls.push(`start:${id}`);
        return { stream_id: "s1" };
      },
      importPcm: async (sid: string, pcm: ArrayBuffer) => {
        calls.push(`pcm:${sid}`);
        assert.ok(pcm.byteLength > 0 && pcm.byteLength <= IMPORT_BLOCK_MAX_BYTES);
        if (options.failAt === blocks.length) throw new Error("디스크 오류");
        blocks.push(new Int16Array(pcm));
        options.onBlock?.(blocks.length);
        return { total_samples: 0 };
      },
      finishImport: async (sid: string) => {
        calls.push(`finish:${sid}`);
      },
      cancelImport: async (sid: string) => {
        calls.push(`cancel:${sid}`);
      },
    },
  };
}

test("toPcm16 downmixes channels and matches the worklet's PCM16 scaling", () => {
  const left = Float32Array.from([1, -1, 0.5, 2, Number.NaN]);
  const right = Float32Array.from([1, -1, -0.5, 2, 0]);
  assert.deepEqual([...new Int16Array(toPcm16([left, right], 0, 5))], [32767, -32768, 0, 32767, 0]);
  assert.deepEqual([...new Int16Array(toPcm16([left], 1, 3))], [-32768, 16384]);
});

test("resampleTo16k produces 16 kHz mono of the expected duration", () => {
  const rate = 48_000;
  const tone = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / rate));
  const out = resampleTo16k([tone, tone], rate);
  assert.equal(out.length, 16_000);
  assert.equal(out.channels.length, 1);
  const peak = out.channels[0].reduce((max, v) => Math.max(max, Math.abs(v)), 0);
  assert.ok(peak > 0.9 && peak <= 1.01);
});

const named = (name: string, size = 10) => new File([new Uint8Array(size)], name);
/** Mock decoder: every sample of a file equals that file's marker value. */
function decoderFor(lengths: Record<string, number>, log?: string[]) {
  return async (blob: Blob) => {
    const name = (blob as File).name;
    log?.push(`decode:${name}`);
    if (!(name in lengths)) throw new Error("unsupported codec");
    const marker = (Object.keys(lengths).indexOf(name) + 1) / 10;
    return { length: lengths[name], channels: [new Float32Array(lengths[name]).fill(marker)] };
  };
}

test("naturalSort orders numbered file names the way people number them", () => {
  const names = ["회의_10.m4a", "회의_2.m4a", "회의_1.m4a", "B.wav", "a.wav", "회의_1a.m4a"];
  assert.deepEqual(naturalSort(names.map((name) => ({ name }))).map((f) => f.name),
    ["회의_1.m4a", "회의_1a.m4a", "회의_2.m4a", "회의_10.m4a", "a.wav", "B.wav"]); // Korean collation: Hangul before Latin, case-insensitive
});

test("several files become one session in natural order, decoded one at a time and finished once", async () => {
  const lengths = { "part_10.wav": 1000, "part_2.wav": IMPORT_BLOCK_SAMPLES + 5, "part_1.wav": 700 };
  const fake = fakeBridge();
  const log = fake.calls;
  const progress: string[] = [];
  const result = await importAudioFiles({
    files: [named("part_10.wav", 30), named("part_2.wav", 20), named("part_1.wav", 10)],
    meetingId: "m1", bridge: fake.bridge, signal: new AbortController().signal,
    decode: decoderFor(lengths, log),
    onProgress: (p) => progress.push(`${p.phase}:${p.fileIndex}/${p.fileCount}:${p.fileName}:${p.fraction.toFixed(2)}`),
  });
  assert.deepEqual(log, [
    "decode:part_1.wav", "start:m1", "pcm:s1",
    "decode:part_2.wav", "pcm:s1", "pcm:s1", "pcm:s1",
    "decode:part_10.wav", "pcm:s1", "pcm:s1",
    "finish:s1",
  ]);
  // file 1, gap, file 2 (two blocks), gap, file 3
  assert.deepEqual(fake.blocks.map((b) => b.length), [700, FILE_GAP_SAMPLES, IMPORT_BLOCK_SAMPLES, 5, FILE_GAP_SAMPLES, 1000]);
  assert.ok(fake.blocks[1].every((v) => v === 0) && fake.blocks[4].every((v) => v === 0), "gaps are pure silence");
  const markers = [fake.blocks[0][0], fake.blocks[2][0], fake.blocks[5][0]];
  assert.deepEqual(markers, [0.3, 0.2, 0.1].map((v) => Math.round(v * 32767)), "audio follows name order");
  assert.equal(result.files, 3);
  assert.equal(result.samples, 700 + IMPORT_BLOCK_SAMPLES + 5 + 1000 + 2 * FILE_GAP_SAMPLES);
  assert.equal(progress[0], "decoding:1/3:part_1.wav:0.00");
  assert.ok(progress.includes("decoding:2/3:part_2.wav:0.17"), "overall progress is weighted by file size");
  assert.equal(progress.at(-1), "finishing:3/3:part_10.wav:1.00");
});

test("a single file is imported without any inserted silence", async () => {
  const fake = fakeBridge();
  const result = await importAudioFiles({
    files: [named("only.mp3")], meetingId: "m1", bridge: fake.bridge, signal: new AbortController().signal,
    decode: decoderFor({ "only.mp3": IMPORT_BLOCK_SAMPLES * 2 + 1234 }),
  });
  assert.equal(result.samples, IMPORT_BLOCK_SAMPLES * 2 + 1234);
  assert.deepEqual(fake.calls, ["start:m1", "pcm:s1", "pcm:s1", "pcm:s1", "finish:s1"]);
});

test("a later undecodable file cancels the whole session and names the file", async () => {
  const fake = fakeBridge();
  await assert.rejects(
    importAudioFiles({
      files: [named("1.wav"), named("2.wma")], meetingId: "m1", bridge: fake.bridge, signal: new AbortController().signal,
      decode: decoderFor({ "1.wav": 100 }),
    }),
    /'2\.wma' 파일을 읽지 못했습니다/,
  );
  assert.deepEqual(fake.calls, ["start:m1", "pcm:s1", "cancel:s1"]);
  const first = fakeBridge();
  await assert.rejects(
    importAudioFiles({ files: [named("bad.wma")], meetingId: "m1", bridge: first.bridge, signal: new AbortController().signal, decode: decoderFor({}) }),
    /bad\.wma/,
  );
  assert.deepEqual(first.calls, [], "nothing is opened when the first file cannot be read");
  await assert.rejects(
    importAudioFiles({ files: [named("ok.wav"), new File([], "empty.wav")], meetingId: "m1", bridge: first.bridge, signal: new AbortController().signal, decode: decoderFor({}) }),
    /'empty\.wav' 파일이 비어/,
  );
  assert.deepEqual(first.calls, []);
});

test("cancelling between files, mid-upload or during decoding discards the session", async () => {
  const between = new AbortController();
  const fake = fakeBridge({ onBlock: (n) => { if (n === 1) between.abort(); } });
  await assert.rejects(
    importAudioFiles({ files: [named("a.wav"), named("b.wav")], meetingId: "m1", bridge: fake.bridge, signal: between.signal, decode: decoderFor({ "a.wav": 10, "b.wav": 10 }) }),
    ImportCancelled,
  );
  assert.deepEqual(fake.calls, ["start:m1", "pcm:s1", "cancel:s1"]);

  const failing = fakeBridge({ failAt: 1 });
  await assert.rejects(
    importAudioFiles({ files: [named("a.wav")], meetingId: "m1", bridge: failing.bridge, signal: new AbortController().signal, decode: decoderFor({ "a.wav": IMPORT_BLOCK_SAMPLES * 3 }) }),
    /디스크 오류/,
  );
  assert.deepEqual(failing.calls, ["start:m1", "pcm:s1", "pcm:s1", "cancel:s1"]);

  const early = new AbortController();
  const untouched = fakeBridge();
  const decode = decoderFor({ "a.wav": 10 });
  await assert.rejects(
    importAudioFiles({ files: [named("a.wav")], meetingId: "m1", bridge: untouched.bridge, signal: early.signal, decode: async (f) => { early.abort(); return decode(f); } }),
    ImportCancelled,
  );
  assert.deepEqual(untouched.calls, [], "cancel during decoding never opens a stream");
});
