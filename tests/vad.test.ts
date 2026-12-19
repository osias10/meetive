import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join, sep } from "node:path";
import test from "node:test";
import { pcmToWav } from "../src/inference/local.ts";
import { NATIVE_MANIFEST, VAD_MANIFEST } from "../src/inference/manifest.ts";
import { verifyFileSync } from "../src/inference/models.ts";
import { LocalSpeechDetector, parseVadOutput } from "../src/inference/vad.ts";

const nativeRoot = resolve("native/resources");
const executablePath = join(nativeRoot, NATIVE_MANIFEST.vadExecutable);
const modelPath = join(nativeRoot, VAD_MANIFEST.filename);
const nativeAvailable =
  process.platform === "win32" &&
  existsSync(executablePath) &&
  existsSync(modelPath);
const testRoot = resolve(".test-data");

async function workspace() {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, "vad-unit-"));
  return {
    directory,
    async close() {
      const target = resolve(directory);
      assert.ok(target.startsWith(testRoot + sep));
      await rm(target, { recursive: true, force: true });
    },
  };
}

test("VAD helper centiseconds map to original samples without collapsing gaps", () => {
  const ranges = parseVadOutput(
    `
Detected 2 speech segments:
Speech segment 0: start = 25.00, end = 150.00
Speech segment 1: start = 350.00, end = 490.00
`,
    80000,
  );
  assert.deepEqual(ranges, [
    { start_sample: 4000, end_sample: 24000 },
    { start_sample: 56000, end_sample: 78400 },
  ]);
  assert.deepEqual(
    parseVadOutput("\r\nDetected 0 speech segments:\r\n\r\n", 16000),
    [],
  );
  // The last Silero window may be rounded to 512 samples. Nothing can extend
  // the returned interval past the actual input sample count.
  assert.deepEqual(
    parseVadOutput(
      "Detected 1 speech segments:\nSpeech segment 0: start = 1.00, end = 102.00\n",
      16000,
    ),
    [{ start_sample: 160, end_sample: 16000 }],
  );
});

test("empty, malformed, duplicate and impossible VAD output is never treated as silence", () => {
  const invalid = [
    "",
    "VAD unavailable",
    "Detected 1 speech segments:",
    "Detected 0 speech segments:\nSpeech segment 0: start = 0.00, end = 1.00",
    "Detected 1 speech segments:\nSpeech segment 1: start = 0.00, end = 50.00",
    "Detected 1 speech segments:\nSpeech segment 0: start = -1.00, end = 50.00",
    "Detected 1 speech segments:\nSpeech segment 0: start = 50.00, end = 50.00",
    "Detected 1 speech segments:\nSpeech segment 0: start = 10.00, end = 200.00",
    "Detected 1 speech segments:\nSpeech segment 0: start = 100.00, end = 101.00",
    "Detected 2 speech segments:\nSpeech segment 0: start = 0.00, end = 60.00\nSpeech segment 1: start = 50.00, end = 90.00",
    "Detected 1 speech segments:\nSpeech segment 0: start = NaN, end = Infinity",
    "x".repeat(128 * 1024 + 1),
  ];
  for (const output of invalid)
    assert.throws(
      () => parseVadOutput(output, 16000),
      /INVALID_LOCAL_VAD_RESULT/,
    );
  for (const samples of [0, -1, 1.5, NaN, 16000 * 121])
    assert.throws(
      () => parseVadOutput("Detected 0 speech segments:", samples),
      /INVALID_LOCAL_VAD_RESULT/,
    );
});

test("missing VAD runtime and invalid canonical WAV inputs fail clearly", async () => {
  const space = await workspace();
  const missing = join(space.directory, "missing");
  try {
    await assert.rejects(
      new LocalSpeechDetector({
        executablePath: missing,
        modelPath: missing,
      }).detectSpeech(missing, 16000),
      /LOCAL_VAD_NOT_INSTALLED/,
    );
    const dummy = join(space.directory, "dummy");
    await writeFile(dummy, "fixture");
    await assert.rejects(
      new LocalSpeechDetector({
        executablePath: dummy,
        modelPath: missing,
      }).detectSpeech(dummy, 16000),
      /LOCAL_VAD_MODEL_NOT_INSTALLED/,
    );
    const detector = new LocalSpeechDetector({
      executablePath: dummy,
      modelPath: dummy,
    });
    const wavPath = join(space.directory, "audio.wav");
    const wav = pcmToWav(Buffer.alloc(32000));
    await writeFile(wavPath, wav);
    await assert.rejects(
      detector.detectSpeech(wavPath, 8000),
      /INVALID_LOCAL_VAD_INPUT/,
    );
    const stereo = Buffer.from(wav);
    stereo.writeUInt16LE(2, 22);
    await writeFile(wavPath, stereo);
    await assert.rejects(
      detector.detectSpeech(wavPath, 16000),
      /INVALID_LOCAL_VAD_INPUT/,
    );
    await assert.rejects(
      detector.detectSpeech(wavPath, 0),
      /INVALID_LOCAL_VAD_INPUT/,
    );
    await assert.rejects(
      detector.detectSpeech(wavPath, 16000, AbortSignal.abort()),
      /STT_CANCELLED/,
    );
  } finally {
    await space.close();
  }
});

test(
  "bundled neural VAD rejects digital silence and low background noise without changing WAV bytes",
  { skip: !nativeAvailable },
  async () => {
    assert.ok(
      verifyFileSync(executablePath, {
        bytes: NATIVE_MANIFEST.vadExecutableBytes,
        sha256: NATIVE_MANIFEST.vadExecutableSha256,
      }),
    );
    assert.ok(verifyFileSync(modelPath, VAD_MANIFEST));
    const space = await workspace();
    try {
      const detector = new LocalSpeechDetector({
        executablePath,
        modelPath,
        threads: 2,
      });
      const samples = 16000 * 10;
      const silence = Buffer.alloc(samples * 2);
      const noise = Buffer.alloc(samples * 2);
      let seed = 42;
      for (let index = 0; index < samples; index++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        noise.writeInt16LE(
          Math.round(((seed / 4294967296) * 2 - 1) * 200),
          index * 2,
        );
      }
      for (const [name, pcm] of [
        ["silence", silence],
        ["noise", noise],
      ] as const) {
        const wav = pcmToWav(pcm);
        const path = join(space.directory, `${name}.wav`);
        await writeFile(path, wav);
        assert.deepEqual(await detector.detectSpeech(path, samples), [], name);
        assert.deepEqual(
          await readFile(path),
          wav,
          "the source WAV must remain byte-identical",
        );
      }
    } finally {
      await space.close();
    }
  },
);

test(
  "native VAD cancellation and timeout await subprocess exit instead of accepting an empty result",
  { skip: !nativeAvailable },
  async () => {
    const space = await workspace();
    try {
      const path = join(space.directory, "long.wav");
      const samples = 16000 * 120;
      await writeFile(path, pcmToWav(Buffer.alloc(samples * 2)));
      const detector = new LocalSpeechDetector({
        executablePath,
        modelPath,
        threads: 1,
        timeoutMs: 1,
      });
      await assert.rejects(
        detector.detectSpeech(path, samples),
        /LOCAL_VAD_TIMEOUT/,
      );
      const controller = new AbortController();
      const pending = new LocalSpeechDetector({
        executablePath,
        modelPath,
        threads: 1,
      }).detectSpeech(path, samples, controller.signal);
      const timer = setTimeout(() => controller.abort(), 5);
      try {
        await assert.rejects(pending, /STT_CANCELLED/);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await space.close();
    }
  },
);
