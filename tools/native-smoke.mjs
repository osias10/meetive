import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { LocalTranscriber } from "../src/inference/local.ts";
import {
  getModelManifest,
  MODEL_MANIFEST,
  NATIVE_MANIFEST,
} from "../src/inference/manifest.ts";

// Supply an authorized 16 kHz / mono / s16le WAV, e.g. synthetic Korean speech.
if (!process.argv[2])
  throw new Error(
    "Usage: node tools/native-smoke.mjs input.wav [model-directory] [model-id]",
  );
const model = getModelManifest(process.argv[4] ?? MODEL_MANIFEST.id);
const wav = await readFile(process.argv[2]);
if (
  wav.toString("ascii", 0, 4) !== "RIFF" ||
  wav.toString("ascii", 8, 12) !== "WAVE"
)
  throw new Error("WAV required");
let offset = 12;
let pcm;
let validFormat = false;
while (offset + 8 <= wav.length) {
  const size = wav.readUInt32LE(offset + 4);
  const type = wav.toString("ascii", offset, offset + 4);
  if (type === "fmt ")
    validFormat =
      wav.readUInt16LE(offset + 8) === 1 &&
      wav.readUInt16LE(offset + 10) === 1 &&
      wav.readUInt32LE(offset + 12) === 16000 &&
      wav.readUInt16LE(offset + 22) === 16;
  if (type === "data") pcm = wav.subarray(offset + 8, offset + 8 + size);
  offset += 8 + size + (size % 2);
}
if (!validFormat || !pcm?.length)
  throw new Error("16 kHz mono signed-16 WAV required");
const transcriber = new LocalTranscriber({
  executablePath: resolve("native/resources/whisper-cli.exe"),
  modelPath: resolve(process.argv[3] ?? "models", model.filename),
  model,
  temporaryDirectory: resolve("native/downloads/smoke-tmp"),
});
const started = performance.now();
const result = await transcriber.transcribe(
  {
    type: "start",
    job_id: "native-smoke",
    attempt_generation: 1,
    stream_id: "synthetic-voice",
    purpose: "final",
    sample_rate: 16000,
    input_start_sample: 0,
    owned_start_sample: 0,
    owned_end_sample: pcm.length / 2,
    sample_count: pcm.length / 2,
    language: "ko",
    glossary: [],
  },
  pcm,
);
if (!result.segments.length)
  throw new Error("Real CPU inference returned no recognized speech");
const report = {
  engine: NATIVE_MANIFEST.version,
  model: model.id,
  duration_seconds: pcm.length / 32000,
  elapsed_seconds: Math.round((performance.now() - started) / 10) / 100,
  segment_count: result.segments.length,
  character_count: result.segments.reduce(
    (sum, segment) => sum + segment.text.length,
    0,
  ),
  note: "Synthetic Korean speech smoke test only; not real meeting accuracy or sustained CPU throughput validation.",
};
await mkdir("native/downloads", { recursive: true });
await writeFile(
  "native/downloads/smoke-report.json",
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report));
