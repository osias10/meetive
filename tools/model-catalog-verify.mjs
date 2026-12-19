import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { performance } from "node:perf_hooks";
import { getModelManifest } from "../src/inference/manifest.ts";
import { verifyFileSync } from "../src/inference/models.ts";
import { LocalTranscriber } from "../src/inference/local.ts";

// Real artifacts only. --smoke is explicit so metadata checks do not consume inference slots.
const args = process.argv.slice(2);
const smokeIndex = args.indexOf("--smoke");
const fixturePath = smokeIndex >= 0 ? args[smokeIndex + 1] : undefined;
if (smokeIndex >= 0) {
  if (!fixturePath) throw new Error("--smoke requires a 16 kHz mono PCM WAV");
  args.splice(smokeIndex, 2);
}
const modelDirectory = resolve(args.shift() ?? "models");
const ids = args.length
  ? args
  : ["whisper-medium-q5_0", "whisper-large-v3-turbo-q5_0"];
const models = ids.map(getModelManifest);
const outputDirectory = resolve(".test-data/model-catalog-verification");
await mkdir(outputDirectory, { recursive: true });
let pcm;
if (fixturePath) {
  const wav = await readFile(fixturePath);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  let validFormat = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    const kind = wav.toString("ascii", offset, offset + 4);
    assert.ok(offset + 8 + size <= wav.length, "Truncated WAV chunk");
    if (kind === "fmt ") {
      assert.ok(size >= 16);
      validFormat =
        wav.readUInt16LE(offset + 8) === 1 &&
        wav.readUInt16LE(offset + 10) === 1 &&
        wav.readUInt32LE(offset + 12) === 16000 &&
        wav.readUInt16LE(offset + 22) === 16;
    }
    if (kind === "data") pcm = wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  assert.ok(
    validFormat && pcm?.length && pcm.length % 2 === 0,
    "16 kHz mono signed-16 PCM WAV required",
  );
}
const metadataCache = new Map();
const report = {
  generated_at: new Date().toISOString(),
  note: "Artifact integrity and optional synthetic-speech CPU compatibility only. One short fixture run per model, without warmup or repeated trials; not meeting accuracy, sustained throughput, GPU validation, or real-time hardware qualification.",
  models: [],
};
for (const model of models) {
  const metadataUrl = `https://huggingface.co/api/models/${model.repository}/tree/${model.revision}?recursive=false&expand=false`;
  if (!metadataCache.has(metadataUrl)) {
    const response = await fetch(metadataUrl, {
      signal: AbortSignal.timeout(30000),
    });
    assert.ok(response.ok, `Official metadata HTTP ${response.status}`);
    metadataCache.set(metadataUrl, await response.json());
  }
  const metadata = metadataCache
    .get(metadataUrl)
    .find((entry) => entry.path === model.filename);
  assert.ok(metadata, `Missing official model: ${model.filename}`);
  assert.equal(metadata.size, model.bytes);
  assert.equal(metadata.lfs.oid, model.sha256);
  const modelPath = join(modelDirectory, model.filename);
  assert.ok(
    verifyFileSync(modelPath, model),
    `Installed model checksum failed: ${model.id}`,
  );
  const result = {
    id: model.id,
    revision: model.revision,
    bytes: model.bytes,
    sha256: model.sha256,
    official_metadata_verified: true,
    artifact_verified: true,
    cpu_smoke: null,
  };
  if (pcm) {
    const transcriber = new LocalTranscriber({
      executablePath: resolve("native/resources/whisper-cli.exe"),
      modelPath,
      model,
      temporaryDirectory: join(outputDirectory, "cpu-tmp"),
    });
    const started = performance.now();
    const inference = await transcriber.transcribe(
      {
        type: "start",
        job_id: model.id,
        attempt_generation: 1,
        stream_id: "model-compatibility-fixture",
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
    assert.equal(inference.model_info.model, model.id);
    assert.equal(inference.model_info.revision, model.revision);
    assert.ok(inference.segments.length > 0, "No speech recognized in fixture");
    result.cpu_smoke = {
      engine: inference.model_info.engine,
      audio_seconds: pcm.length / 32000,
      elapsed_seconds: Math.round((performance.now() - started) / 10) / 100,
      segment_count: inference.segments.length,
      character_count: inference.segments.reduce(
        (count, segment) => count + segment.text.length,
        0,
      ),
    };
  }
  report.models.push(result);
  console.log(JSON.stringify(result));
}
const reportPath = join(
  outputDirectory,
  pcm ? "cpu-smoke.json" : "artifacts.json",
);
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Saved ${reportPath}`);
