import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { LocalTranscriber } from "../src/inference/local.ts";
import type { SpeechRange } from "../src/inference/vad.ts";
import type { SttRequest } from "../src/shared/contracts.ts";

const request: SttRequest = {
  type: "start",
  job_id: "gated-transcriber",
  attempt_generation: 4,
  stream_id: "source-stream",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 320000,
  owned_start_sample: 336000,
  owned_end_sample: 464000,
  sample_count: 160000,
  language: "ko",
  glossary: ["미티브", "김민수"],
};
type StubInternals = {
  speechDetector: {
    detectSpeech: (
      wavPath: string,
      sampleCount: number,
      signal?: AbortSignal,
    ) => Promise<SpeechRange[]>;
  };
  run: (args: string[], signal?: AbortSignal) => Promise<void>;
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "meetive-local-transcriber-"));
  const temporaryDirectory = join(root, "requests");
  const modelPath = join(root, "fixture-model.bin");
  await mkdir(temporaryDirectory);
  await writeFile(modelPath, "fixture only; native engine is stubbed");
  t.after(async () => {
    assert.ok(
      resolve(root).startsWith(
        resolve(tmpdir()) + sep + "meetive-local-transcriber-",
      ),
    );
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  const transcriber = new LocalTranscriber({
    executablePath: process.execPath,
    modelPath,
    temporaryDirectory,
    model: { id: "fixture-small", revision: "fixture-revision" },
    threads: 2,
  });
  const internal = transcriber as unknown as StubInternals;
  const recognitions: { args: string[]; wav: Buffer }[] = [];
  const detections: { sampleCount: number; wav: Buffer }[] = [];
  let speech: SpeechRange[] = [];
  internal.speechDetector.detectSpeech = async (path, sampleCount) => {
    detections.push({ sampleCount, wav: await readFile(path) });
    return speech;
  };
  let transcription: unknown[] = [];
  internal.run = async (args) => {
    const wav = await readFile(args[args.indexOf("--file") + 1]);
    recognitions.push({ args: [...args], wav });
    const prefix = args[args.indexOf("--output-file") + 1];
    await writeFile(`${prefix}.json`, JSON.stringify({ transcription }));
  };
  const pcm = Buffer.alloc(request.sample_count * 2);
  for (let i = 0; i < request.sample_count; i++)
    pcm.writeInt16LE((i % 20001) - 10000, i * 2);
  return {
    transcriber,
    internal,
    recognitions,
    detections,
    pcm,
    setSpeech: (ranges: SpeechRange[]) => {
      speech = ranges;
    },
    setTranscript: (parts: unknown[]) => {
      transcription = parts;
    },
    assertClean: async () =>
      assert.deepEqual(await readdir(temporaryDirectory), []),
  };
}

test("confirmed silence completes the owned job without starting recognition or changing caller audio", async (t) => {
  const f = await fixture(t);
  const original = Buffer.from(f.pcm);
  const result = await f.transcriber.transcribe(request, f.pcm);
  assert.equal(f.detections.length, 1);
  assert.equal(f.detections[0].sampleCount, request.sample_count);
  assert.deepEqual(f.detections[0].wav.subarray(44), original);
  assert.deepEqual(result.segments, []);
  assert.deepEqual(result.raw_segments, []);
  assert.equal(result.job_id, request.job_id);
  assert.equal(result.attempt_generation, request.attempt_generation);
  assert.equal(f.recognitions.length, 0);
  assert.deepEqual(f.pcm, original);
  await f.assertClean();
});

test("speech in context alone does not create a transcript for a silent owned range", async (t) => {
  const f = await fixture(t);
  f.setSpeech([
    { start_sample: 0, end_sample: 16000 },
    { start_sample: 144000, end_sample: 160000 },
  ]);
  const result = await f.transcriber.transcribe(request, f.pcm);
  assert.deepEqual(result.segments, []);
  assert.equal(f.recognitions.length, 0);
  await f.assertClean();
});

test("continuous speech crop restores source times, retains internal pauses and genuine closing phrases", async (t) => {
  const f = await fixture(t);
  const original = Buffer.from(f.pcm);
  f.setSpeech([
    { start_sample: 48000, end_sample: 56000 },
    { start_sample: 72000, end_sample: 80000 },
  ]);
  f.setTranscript([
    { text: "감사합니다", offsets: { from: 200, to: 700 } },
    { text: "끝", offsets: { from: 1700, to: 2200 } },
  ]);
  const result = await f.transcriber.transcribe(request, f.pcm);
  assert.equal(f.recognitions.length, 1);
  const crop = f.recognitions[0].wav;
  assert.equal(crop.readUInt32LE(40), (83200 - 44800) * 2);
  assert.deepEqual(crop.subarray(44), original.subarray(44800 * 2, 83200 * 2));
  assert.deepEqual(
    result.segments.map(({ text, start_sample, end_sample }) => ({
      text,
      start_sample,
      end_sample,
    })),
    [
      { text: "감사합니다", start_sample: 368000, end_sample: 376000 },
      { text: "끝", start_sample: 392000, end_sample: 400000 },
    ],
  );
  assert.equal(result.raw_segments![0].start_sample, 368000);
  assert.deepEqual(f.pcm, original);
  await f.assertClean();
});

test("final recognition uses beam five while previews use beam one, with temperature fallback disabled", async (t) => {
  const f = await fixture(t);
  f.setSpeech([{ start_sample: 16000, end_sample: 24000 }]);
  f.setTranscript([{ text: "네", offsets: { from: 200, to: 700 } }]);
  for (const purpose of ["final", "preview"] as const) {
    const result = await f.transcriber.transcribe(
      { ...request, purpose },
      f.pcm,
    );
    const args = f.recognitions.at(-1)!.args;
    const value = (option: string) => args[args.indexOf(option) + 1];
    assert.equal(value("--beam-size"), purpose === "final" ? "5" : "1");
    assert.equal(value("--temperature"), "0");
    assert.ok(args.includes("--no-fallback"));
    assert.equal(value("--prompt"), "미티브, 김민수");
    assert.match(
      result.model_info.engine,
      purpose === "final" ? /beam5$/ : /beam1$/,
    );
    await f.assertClean();
  }
});

test("VAD failure rejects instead of committing silence and releases the transcriber for retry", async (t) => {
  const f = await fixture(t);
  f.internal.speechDetector.detectSpeech = async () => {
    throw new Error("INVALID_LOCAL_VAD_RESULT");
  };
  await assert.rejects(
    f.transcriber.transcribe(request, f.pcm),
    /INVALID_LOCAL_VAD_RESULT/,
  );
  assert.equal(f.recognitions.length, 0);
  await f.assertClean();
  f.internal.speechDetector.detectSpeech = async () => [];
  assert.deepEqual(
    (await f.transcriber.transcribe(request, f.pcm)).segments,
    [],
  );
  await f.assertClean();
});

test("cancellation during VAD rejects before silence or transcription can be returned", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.internal.speechDetector.detectSpeech = async () => {
    controller.abort(new Error("TEST_CANCELLED"));
    return [];
  };
  await assert.rejects(
    f.transcriber.transcribe(request, f.pcm, controller.signal),
    /TEST_CANCELLED/,
  );
  assert.equal(f.recognitions.length, 0);
  await f.assertClean();
  f.internal.speechDetector.detectSpeech = async () => [];
  assert.deepEqual(
    (await f.transcriber.transcribe(request, f.pcm)).segments,
    [],
  );
  await f.assertClean();
});

test("cancellation after recognition prevents a completed result from escaping and removes temporary files", async (t) => {
  const f = await fixture(t);
  f.setSpeech([{ start_sample: 16000, end_sample: 24000 }]);
  const controller = new AbortController();
  const run = f.internal.run;
  f.internal.run = async (args, signal) => {
    await run(args, signal);
    controller.abort(new Error("TEST_CANCELLED_AFTER_RECOGNITION"));
  };
  await assert.rejects(
    f.transcriber.transcribe(request, f.pcm, controller.signal),
    /TEST_CANCELLED_AFTER_RECOGNITION/,
  );
  assert.equal(f.recognitions.length, 1);
  await f.assertClean();
});

test("an already canceled job neither runs VAD nor starts recognition", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort(new Error("PRE_CANCELLED"));
  await assert.rejects(
    f.transcriber.transcribe(request, f.pcm, controller.signal),
    /PRE_CANCELLED/,
  );
  assert.equal(f.detections.length, 0);
  assert.equal(f.recognitions.length, 0);
  await f.assertClean();
});
