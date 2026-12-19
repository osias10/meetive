import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { getModelManifest } from "../src/inference/manifest.ts";

// Uses synthetic fixtures only. No user profile, microphone, or network access.
// Capture baseline before changing the implementation:
// node tools/stt-quality-smoke.mjs --phase baseline
// Reuse exactly those generated WAVs for the revised implementation:
// MEETIVE_STT_QUALITY_DIR=.test-data/stt-quality-... node tools/stt-quality-smoke.mjs
// MEETIVE_STT_EXECUTABLE can point into an unpacked installer resources/native.
const phaseIndex = process.argv.indexOf("--phase");
const phase = phaseIndex < 0 ? "final" : process.argv[phaseIndex + 1];
if (!["baseline", "final", "decode"].includes(phase))
  throw new Error("Expected --phase baseline, final, or decode");
const reportLabel = process.env.MEETIVE_STT_REPORT_LABEL || phase;
if (!/^[A-Za-z0-9._-]+$/.test(reportLabel))
  throw new Error("Invalid report label");
const root = process.cwd();
const run = resolve(
  process.env.MEETIVE_STT_QUALITY_DIR ||
    join(".test-data", `stt-quality-${Date.now()}`),
);
const scoped = relative(resolve(".test-data"), run);
if (
  scoped === ".." ||
  scoped.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
  isAbsolute(scoped)
)
  throw new Error(
    "Quality artifacts must stay within this workspace's .test-data directory",
  );
await mkdir(run, { recursive: true });
const model = getModelManifest(
  process.env.MEETIVE_STT_MODEL_ID || "whisper-small-q5_1",
);
const modelPath = resolve(
  process.env.MEETIVE_STT_MODEL_PATH || join("models", model.filename),
);
const executablePath = resolve(
  process.env.MEETIVE_STT_EXECUTABLE || "native/resources/whisper-cli.exe",
);
const threads = Math.min(8, Math.max(1, availableParallelism() - 2));
const baselineModule = resolve(
  process.env.MEETIVE_STT_BASELINE_MODULE ||
    ".test-data/stt-quality-baseline/local.cjs",
);
const fixtureManifest = join(run, "fixtures.json");
const source = [
  {
    id: "normal",
    text: "김민수 담당자는 다음 주 금요일까지 오류 열두 건을 확인합니다. 예산은 삼백만 원으로 결정했습니다.",
  },
  { id: "thanks", text: "감사합니다." },
  { id: "end", text: "끝." },
  { id: "yes", text: "네." },
  { id: "no", text: "아니요." },
];

async function child(executable, args, options = {}) {
  await new Promise((resolveDone, reject) => {
    const process = spawn(executable, args, {
      windowsHide: true,
      shell: false,
      stdio: "ignore",
      ...options,
    });
    const timeout = setTimeout(() => process.kill(), 180000);
    process.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    process.once("close", (code) => {
      clearTimeout(timeout);
      code === 0
        ? resolveDone()
        : reject(new Error(`Fixture process exited ${code}`));
    });
  });
}

function readPcm(wav) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  let valid = false;
  let pcm;
  for (let cursor = 12; cursor + 8 <= wav.length;) {
    const size = wav.readUInt32LE(cursor + 4);
    const name = wav.toString("ascii", cursor, cursor + 4);
    if (name === "fmt ")
      valid =
        wav.readUInt16LE(cursor + 8) === 1 &&
        wav.readUInt16LE(cursor + 10) === 1 &&
        wav.readUInt32LE(cursor + 12) === 16000 &&
        wav.readUInt16LE(cursor + 22) === 16;
    if (name === "data") pcm = wav.subarray(cursor + 8, cursor + 8 + size);
    cursor += 8 + size + (size % 2);
  }
  assert.ok(valid && pcm?.length, "Expected 16 kHz / mono / s16le WAV fixture");
  return pcm;
}

function wav(pcm) {
  const out = Buffer.alloc(44 + pcm.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + pcm.length, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(16000, 24);
  out.writeUInt32LE(32000, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(pcm.length, 40);
  pcm.copy(out, 44);
  return out;
}

if (!existsSync(fixtureManifest)) {
  if (process.platform !== "win32")
    throw new Error(
      "Generating Korean synthetic fixtures requires Windows with a ko-KR SAPI voice",
    );
  const input = join(run, "synthesis-input.json");
  await writeFile(input, JSON.stringify(source));
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $voice = $speaker.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'ko-KR' } | Select-Object -First 1
  if (-not $voice) { throw 'A Korean SAPI voice is required.' }
  $speaker.SelectVoice($voice.VoiceInfo.Name)
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $fixtures = Get-Content -LiteralPath $env:MEETIVE_SYNTHESIS_INPUT -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($fixture in $fixtures) {
    $speaker.SetOutputToWaveFile((Join-Path $env:MEETIVE_SYNTHESIS_DIR ($fixture.id + '-source.wav')), $format)
    $speaker.Speak($fixture.text)
    $speaker.SetOutputToNull()
  }
  [System.IO.File]::WriteAllText((Join-Path $env:MEETIVE_SYNTHESIS_DIR 'voice.json'), (@{name=$voice.VoiceInfo.Name;culture=$voice.VoiceInfo.Culture.Name} | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
} finally { $speaker.Dispose() }`;
  await child(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      env: {
        ...process.env,
        MEETIVE_SYNTHESIS_INPUT: input,
        MEETIVE_SYNTHESIS_DIR: run,
      },
    },
  );
  const fixtures = [];
  async function save(id, pcm, reference, kind, extra = {}) {
    const filename = `${id}.wav`;
    const bytes = wav(pcm);
    await writeFile(join(run, filename), bytes);
    fixtures.push({
      id,
      filename,
      reference,
      kind,
      sample_count: pcm.length / 2,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      ...extra,
    });
  }
  await save("silence_10s", Buffer.alloc(320000), "", "silence");
  let random = 0x12345678;
  const noise = Buffer.alloc(320000);
  for (let i = 0; i < noise.length / 2; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    noise.writeInt16LE(Math.round(((random / 0xffffffff) * 2 - 1) * 24), i * 2);
  }
  await save("low_noise_10s", noise, "", "silence");
  const silence = (seconds) => Buffer.alloc(Math.round(seconds * 32000));
  const normal = readPcm(await readFile(join(run, "normal-source.wav")));
  for (const entry of source) {
    const pcm = readPcm(await readFile(join(run, `${entry.id}-source.wav`)));
    await save(
      entry.id,
      Buffer.concat([silence(0.25), pcm, silence(0.4)]),
      entry.text,
      entry.id === "normal" ? "speech" : "short",
    );
  }
  for (const gain of [0.1, 0.05]) {
    const soft = Buffer.alloc(normal.length);
    for (let i = 0; i < normal.length; i += 2)
      soft.writeInt16LE(Math.round(normal.readInt16LE(i) * gain), i);
    await save(
      `soft_${Math.round(gain * 100)}pct`,
      Buffer.concat([silence(0.25), soft, silence(0.4)]),
      source[0].text,
      "speech",
      { gain },
    );
  }
  await save(
    "leading_trailing_silence",
    Buffer.concat([silence(5), normal, silence(5)]),
    source[0].text,
    "speech",
  );
  const midpoint = Math.floor(normal.length / 4);
  const origin = 100000;
  const overlap = 16000;
  await save(
    "boundary_left",
    normal.subarray(0, (midpoint + overlap) * 2),
    source[0].text,
    "boundary",
    {
      input_start_sample: origin,
      owned_start_sample: origin,
      owned_end_sample: origin + midpoint,
    },
  );
  await save(
    "boundary_right",
    normal.subarray((midpoint - overlap) * 2),
    source[0].text,
    "boundary",
    {
      input_start_sample: origin + midpoint - overlap,
      owned_start_sample: origin + midpoint,
      owned_end_sample: origin + normal.length / 2,
    },
  );
  await writeFile(
    fixtureManifest,
    JSON.stringify(
      {
        voice: JSON.parse(await readFile(join(run, "voice.json"), "utf8")),
        fixtures,
      },
      null,
      2,
    ),
  );
}

const manifest = JSON.parse(await readFile(fixtureManifest, "utf8"));
const selected = process.env.MEETIVE_STT_FIXTURES?.split(",");
const fixtures = manifest.fixtures.filter(
  (fixture) => !selected || selected.includes(fixture.id),
);
if (
  !fixtures.length ||
  selected?.some(
    (id) => !manifest.fixtures.some((fixture) => fixture.id === id),
  )
)
  throw new Error("Requested unknown or empty synthetic fixture set");
const normalizeText = (text) =>
  text.replace(/[^가-힣a-zA-Z0-9]/g, "").toLowerCase();
function cer(expected, actual) {
  const reference = [...normalizeText(expected)];
  const observed = [...normalizeText(actual)];
  let row = observed.map((_, index) => index + 1);
  row.unshift(0);
  for (let i = 1; i <= reference.length; i++) {
    const next = [i];
    for (let j = 1; j <= observed.length; j++)
      next[j] = Math.min(
        next[j - 1] + 1,
        row[j] + 1,
        row[j - 1] + (reference[i - 1] === observed[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return reference.length
    ? Number((row.at(-1) / reference.length).toFixed(4))
    : null;
}
function requestFor(fixture) {
  const origin = fixture.input_start_sample || 0;
  return {
    type: "start",
    job_id: `quality-${fixture.id}`,
    attempt_generation: 1,
    stream_id: "synthetic-quality-fixture",
    purpose: "final",
    sample_rate: 16000,
    input_start_sample: origin,
    owned_start_sample: fixture.owned_start_sample ?? origin,
    owned_end_sample: fixture.owned_end_sample ?? origin + fixture.sample_count,
    sample_count: fixture.sample_count,
    language: "ko",
    glossary: [],
  };
}
const module = await import(
  pathToFileURL(
    phase === "baseline" ? baselineModule : resolve("src/inference/local.ts"),
  ).href
);
const { LocalTranscriber, normalizeWhisperJson } = module.LocalTranscriber
  ? module
  : module.default;
const transcriber = new LocalTranscriber({
  executablePath,
  modelPath,
  model,
  threads,
  temporaryDirectory: join(run, `${phase}-temporary`),
});
const results = [];
console.log(`Synthetic STT quality ${phase}: ${run}`);
for (const fixture of fixtures) {
  const filePath = join(run, fixture.filename);
  const fixtureWav = await readFile(filePath);
  assert.equal(
    createHash("sha256").update(fixtureWav).digest("hex"),
    fixture.sha256,
    "Fixture changed since generation",
  );
  const pcm = readPcm(fixtureWav);
  const request = requestFor(fixture);
  for (const beam of phase === "decode" ? [1, 5] : [null]) {
    const started = performance.now();
    let result;
    let error;
    try {
      if (beam === null) result = await transcriber.transcribe(request, pcm);
      else {
        const prefix = join(run, `${fixture.id}-beam${beam}`);
        await child(
          executablePath,
          [
            "--model",
            modelPath,
            "--file",
            filePath,
            "--language",
            "ko",
            "--threads",
            String(threads),
            "--no-gpu",
            "--no-prints",
            "--output-json-full",
            "--output-file",
            prefix,
            "--beam-size",
            String(beam),
            "--best-of",
            "1",
            "--temperature",
            "0",
            "--no-fallback",
          ],
          { cwd: dirname(executablePath) },
        );
        result = normalizeWhisperJson(
          JSON.parse(await readFile(`${prefix}.json`, "utf8")),
          request,
          model,
        );
      }
    } catch (cause) {
      error = cause.message;
    }
    const text =
      result?.segments.map((segment) => segment.text).join(" ") || "";
    const elapsed = Number(((performance.now() - started) / 1000).toFixed(3));
    const missingKeyTerms =
      fixture.kind === "speech"
        ? [
            ["김민수"],
            ["금요일"],
            ["오류"],
            ["열두", "12"],
            ["예산"],
            ["삼백", "300"],
            ["결정"],
          ].filter(
            (alternatives) =>
              !alternatives.some((term) => normalizeText(text).includes(term)),
          )
        : [];
    const valid =
      !error &&
      (fixture.kind === "silence"
        ? !text.trim()
        : fixture.kind === "short"
          ? normalizeText(text) === normalizeText(fixture.reference)
          : fixture.kind === "speech"
            ? text.trim().length > 0 &&
              cer(fixture.reference, text) <= 0.4 &&
              missingKeyTerms.length === 0
            : Boolean(text.trim()) &&
              result.segments.some((segment) => segment.needs_review));
    const entry = {
      id: fixture.id,
      phase,
      beam,
      reference: fixture.reference,
      text,
      raw_text:
        result?.raw_segments?.map((segment) => segment.text).join(" ") || "",
      segments: result?.segments || [],
      model_info: result?.model_info,
      missing_key_terms: missingKeyTerms,
      error,
      passed: valid,
      cer: fixture.kind === "boundary" ? null : cer(fixture.reference, text),
      duration_seconds: fixture.sample_count / 16000,
      elapsed_seconds: elapsed,
      real_time_factor: Number(
        (elapsed / (fixture.sample_count / 16000)).toFixed(3),
      ),
    };
    results.push(entry);
    await writeFile(
      join(run, `${reportLabel}-report.json`),
      JSON.stringify({ complete: false, results }, null, 2),
    );
    console.log(
      JSON.stringify({
        id: fixture.id,
        beam,
        passed: valid,
        text,
        elapsed_seconds: elapsed,
        error,
      }),
    );
  }
}
const boundaries = results.filter((entry) => entry.id.startsWith("boundary_"));
const report = {
  complete: true,
  passed: results.every((result) => result.passed),
  phase,
  artifacts: run,
  synthetic_voice: manifest.voice,
  model: model.id,
  model_sha256: model.sha256,
  executable: relative(root, executablePath),
  threads,
  cpu: cpus()[0]?.model,
  logical_cores: availableParallelism(),
  memory_gib: Math.round(totalmem() / 2 ** 30),
  results,
  boundary_joined_text: boundaries.map((entry) => entry.text).join(" "),
  note: "Synthetic Korean SAPI smoke only. CER ignores punctuation/spacing but does not normalize spoken numbers. Short genuine words must match; silence/noise must be empty. Long speech checks key terms separately. Boundary checks require preserved text and a review flag, not perfect word accuracy. This is not a real meeting accuracy or sustained CPU throughput claim.",
};
await writeFile(
  join(run, `${reportLabel}-report.json`),
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify({
    passed: report.passed,
    report: join(run, `${reportLabel}-report.json`),
    failures: results.filter((entry) => !entry.passed).map((entry) => entry.id),
  }),
);
if (phase === "final" && !report.passed) process.exitCode = 1;
