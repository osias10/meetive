import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pcmToWav } from "../src/inference/local.ts";
import { MODEL_MANIFEST } from "../src/inference/manifest.ts";
import { verifyFileSync } from "../src/inference/models.ts";

const root = resolve(process.cwd());
const run = join(root, ".test-data", `stt-silence-e2e-${Date.now()}`);
const profile = join(run, "profile");
const inputWav = join(run, "input-silence-10s.wav");
const inputSamples = 16000 * 10;
const executable = process.env.MEETIVE_E2E_EXECUTABLE;
const sourceModel =
  process.env.MEETIVE_E2E_SMALL_MODEL ??
  join(root, "models", MODEL_MANIFEST.filename);
assert.ok(
  existsSync(sourceModel) && verifyFileSync(sourceModel, MODEL_MANIFEST),
  "Provide the verified multilingual Small model in models/ or MEETIVE_E2E_SMALL_MODEL before this E2E.",
);
await mkdir(join(profile, "models"), { recursive: true });
await copyFile(sourceModel, join(profile, "models", MODEL_MANIFEST.filename));
await writeFile(inputWav, pcmToWav(Buffer.alloc(inputSamples * 2)));

const env = { ...process.env, MEETIVE_DATA_DIR: profile };
delete env.ELECTRON_RUN_AS_NODE;
const args = [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  `--use-file-for-fake-audio-capture=${inputWav}`,
];
const errors = [];
const started = Date.now();
let application;
let page;

function isolated(path, base = profile) {
  const inside = relative(resolve(base), resolve(path));
  assert.ok(
    inside &&
      !isAbsolute(inside) &&
      inside !== ".." &&
      !inside.startsWith(`..${sep}`),
    `Test path must be inside its isolated profile: ${path}`,
  );
  return resolve(path);
}

async function launch() {
  application = await electron.launch({
    ...(executable ? { executablePath: executable } : {}),
    args: executable ? args : [".", ...args],
    env,
    timeout: 30000,
  });
  const userData = await application.evaluate(({ app }) =>
    app.getPath("userData"),
  );
  isolated(userData);
  page = await application.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("button", { name: "새 회의", exact: true }).waitFor();
  await page.evaluate(() => {
    window.__silenceEvidence = { partial: [], displayed: [], status: [] };
    window.meetive.onEvent((event) => {
      if (event.type === "partial")
        window.__silenceEvidence.partial.push(event.text ?? "");
      if (event.type === "status")
        window.__silenceEvidence.status.push(event.message ?? "");
    });
    const capture = () => {
      for (const element of document.querySelectorAll(
        ".transcript-row .segment-content p",
      )) {
        const text = element.textContent?.trim();
        if (text && !window.__silenceEvidence.displayed.includes(text))
          window.__silenceEvidence.displayed.push(text);
      }
    };
    new MutationObserver(capture).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
}

async function close() {
  if (!application) return;
  const current = application;
  application = undefined;
  const timer = setTimeout(() => current.process().kill(), 10000);
  try {
    await current.close();
  } finally {
    clearTimeout(timer);
  }
}

async function poll(read, accept, message, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let current;
  do {
    current = await read();
    if (accept(current)) return current;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${message}: ${JSON.stringify(current)}`);
}

const state = () => page.evaluate(() => window.meetive.getState());
const detail = (mid) =>
  page.evaluate((id) => window.meetive.getMeeting(id), mid);
const evidence = () => page.evaluate(() => window.__silenceEvidence);

async function locateMeeting(id) {
  const storage = isolated((await state()).settings.storage_directory);
  for (const entry of await readdir(storage, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = isolated(join(storage, entry.name));
    const manifestPath = join(directory, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    if (JSON.parse(await readFile(manifestPath, "utf8")).meeting_id === id)
      return directory;
  }
  assert.fail("Isolated meeting directory not found");
}

async function inspectArchive(directory, totalSamples) {
  const manifest = JSON.parse(
    await readFile(join(directory, "manifest.json"), "utf8"),
  );
  assert.ok(
    manifest.audio.length > 0,
    "Silent recordings must still have archived WAV files",
  );
  const audio = [];
  let storedSamples = 0;
  for (const chunk of manifest.audio) {
    const path = isolated(join(directory, chunk.path), directory);
    const wav = await readFile(path);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), chunk.samples * 2);
    assert.equal(wav.length, 44 + chunk.samples * 2);
    assert.ok(
      wav.subarray(44).every((byte) => byte === 0),
      "The archived recording must preserve original digital silence",
    );
    storedSamples += chunk.samples;
    audio.push({
      path: chunk.path,
      samples: chunk.samples,
      bytes: wav.length,
      sha256: createHash("sha256").update(wav).digest("hex"),
    });
  }
  assert.equal(storedSamples, totalSamples);
  const db = new DatabaseSync(join(directory, "meeting.sqlite"), {
    readOnly: true,
  });
  try {
    const units = db
      .prepare(
        "SELECT start_sample,end_sample,state,result_json FROM units ORDER BY start_sample",
      )
      .all();
    assert.ok(
      units.length > 0,
      "Silence must be recorded as processed work, not discarded input",
    );
    let through = 0;
    for (const unit of units) {
      assert.equal(unit.state, "done");
      assert.equal(unit.start_sample, through);
      assert.ok(unit.end_sample > through);
      assert.deepEqual(JSON.parse(unit.result_json).segments, []);
      through = unit.end_sample;
    }
    assert.equal(
      through,
      totalSamples,
      "Completed recognition ranges must cover all recorded silence",
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM segments").get().n, 0);
    assert.ok(
      db
        .prepare("SELECT state FROM streams")
        .all()
        .every((stream) => stream.state !== "open"),
    );
    return { audio, completed_units: units.length };
  } finally {
    db.close();
  }
}

try {
  await launch();
  const initial = await state();
  assert.equal(
    initial.meetings.length,
    0,
    "The test must start with an empty isolated library",
  );
  assert.equal(
    initial.settings.model_status.selected_model_id,
    MODEL_MANIFEST.id,
  );
  assert.equal(
    initial.settings.model_status.ready,
    true,
    "Small and the packaged neural VAD must be ready",
  );
  assert.equal(initial.settings.server_url, "");
  assert.equal(initial.settings.has_api_key, false);
  await page.getByRole("button", { name: "새 회의", exact: true }).click();
  await page
    .getByPlaceholder("예: 서비스 기획 주간 회의")
    .fill("예시 · 10초 무음 보존과 자막 억제 시험");
  await page
    .getByRole("radio", { name: "이 PC에서 오프라인에서도 자막 생성" })
    .click();
  await page.getByRole("switch").uncheck();
  await page.getByRole("button", { name: "회의 만들기", exact: true }).click();
  const meeting = (await state()).meetings[0];
  assert.equal(meeting.stt_mode, "local");
  assert.equal(meeting.auto_summary, false);
  await page.getByRole("button", { name: "녹음 시작", exact: true }).click();
  await page
    .getByRole("button", { name: "녹음 종료", exact: true })
    .waitFor({ timeout: 15000 });
  await page.waitForTimeout(10500);
  const during = await evidence();
  assert.ok(
    during.partial.length > 0,
    "The real preview pipeline must report its silent results during recording",
  );
  assert.ok(
    during.partial.every((text) => text.trim() === ""),
    "Silence must never produce temporary caption text",
  );
  assert.deepEqual(
    during.displayed,
    [],
    "No caption text may appear in the meeting view during silence",
  );
  await page.getByRole("button", { name: "녹음 종료", exact: true }).click();
  const completed = await poll(
    () => detail(meeting.id),
    (value) =>
      value.meeting.capture_state === "stopped" &&
      value.meeting.pending_units === 0,
    "Silent recording did not finish and drain its recognition work",
    60000,
  );
  assert.ok(completed.meeting.total_samples >= 16000 * 9);
  assert.equal(completed.meeting.transcription_state, "complete");
  assert.equal(completed.meeting.error, null);
  assert.deepEqual(completed.segments, []);
  assert.deepEqual(completed.items, []);
  assert.deepEqual(completed.gaps, []);
  const seen = await evidence();
  assert.ok(seen.partial.every((text) => text.trim() === ""));
  assert.deepEqual(seen.displayed, []);
  assert.equal(
    [...seen.partial, ...seen.displayed].some((text) =>
      /감사합니다|끝/.test(text),
    ),
    false,
  );
  assert.deepEqual(seen.status, []);
  const directory = await locateMeeting(meeting.id);
  const beforeArchive = await inspectArchive(
    directory,
    completed.meeting.total_samples,
  );
  await page.screenshot({
    path: join(run, "silent-meeting-complete.png"),
    fullPage: true,
  });
  await close();

  await launch();
  const restored = await detail(meeting.id);
  assert.equal((await state()).meetings.length, 1);
  assert.equal(restored.meeting.total_samples, completed.meeting.total_samples);
  assert.equal(restored.meeting.capture_state, "stopped");
  assert.equal(restored.meeting.transcription_state, "complete");
  assert.equal(restored.meeting.pending_units, 0);
  assert.equal(restored.meeting.error, null);
  assert.deepEqual(restored.segments, []);
  const afterArchive = await inspectArchive(
    directory,
    restored.meeting.total_samples,
  );
  assert.deepEqual(
    afterArchive,
    beforeArchive,
    "Restart must preserve original WAV hashes and completed silent work",
  );
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    kind: "Electron + Chromium file microphone + bundled native VAD + isolated Small installation",
    executable: executable ? resolve(executable) : "development Electron",
    elapsed_seconds: (Date.now() - started) / 1000,
    input_samples: inputSamples,
    recorded_samples: restored.meeting.total_samples,
    preview_result_count_during_recording: during.partial.length,
    nonempty_preview_count: 0,
    final_segment_count: restored.segments.length,
    pending_units_after_restart: restored.meeting.pending_units,
    archive: afterArchive,
    checks: [
      "UI-created local meeting with automatic summary disabled",
      "real AudioWorklet capture of a 10-second digital-silence fixture",
      "temporary and final captions remain empty, including 감사합니다 and 끝",
      "all captured samples retained in mono PCM16 WAV files",
      "completed empty recognition results cover every recorded sample",
      "restart preserves WAV hashes, empty transcript and completed work",
    ],
    not_tested: [
      "physical microphone",
      "real room noise",
      "GPU inference",
      "long-running recording",
    ],
  };
  await writeFile(
    join(run, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify({ ...report, artifacts: run }, null, 2));
} catch (error) {
  await page
    ?.screenshot({ path: join(run, "failure.png"), fullPage: true })
    .catch(() => {});
  await writeFile(
    join(run, "report.json"),
    JSON.stringify({ passed: false, error: String(error), errors }, null, 2) +
      "\n",
  );
  console.error("Silence E2E artifacts:", run);
  throw error;
} finally {
  if (application) {
    await application
      .evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      })
      .catch(() => {});
    await close().catch(() => {});
  }
}
