import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { MODEL_CATALOG } from "../src/inference/manifest.ts";

const root = process.cwd();
const run = join(root, ".test-data", `recording-controls-${Date.now()}`);
await mkdir(run, { recursive: true });
await mkdir(join(run, "models"));
const tinyModel = [
  process.env.MEETIVE_E2E_TINY_MODEL,
  join(root, "models", "ggml-tiny-q5_1.bin"),
  join(
    root,
    ".test-data",
    "model-profile-validation",
    "models",
    "ggml-tiny-q5_1.bin",
  ),
].find((candidate) => candidate && existsSync(candidate));
assert.ok(
  tinyModel,
  "Provide a verified ggml-tiny-q5_1.bin via models/ or MEETIVE_E2E_TINY_MODEL before this offline E2E.",
);
await copyFile(tinyModel, join(run, "models", "ggml-tiny-q5_1.bin"));
const env = { ...process.env, MEETIVE_DATA_DIR: run };
delete env.ELECTRON_RUN_AS_NODE;
const packagedExecutable = process.env.MEETIVE_E2E_EXECUTABLE;
const args = [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
];
const errors = [];
const started = Date.now();
let application;
let page;

async function launch() {
  application = await electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    args: packagedExecutable ? args : [".", ...args],
    env,
    timeout: 30000,
  });
  page = await application.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("button", { name: "새 회의", exact: true }).waitFor();
  await application.evaluate(
    ({ BrowserWindow, shell, dialog }, fixtureRoot) => {
      BrowserWindow.getAllWindows()[0].setSize(1000, 700);
      globalThis.__recordingControlsTest = { trash: [], nativeDialogs: 0 };
      const trash = shell.trashItem.bind(shell);
      shell.trashItem = async (directory) => {
        if (
          !directory.toLowerCase().startsWith(fixtureRoot.toLowerCase() + "\\")
        )
          throw new Error(
            "Refusing to trash a path outside the isolated E2E fixture",
          );
        globalThis.__recordingControlsTest.trash.push(directory);
        return trash(directory);
      };
      dialog.showMessageBox = async () => {
        globalThis.__recordingControlsTest.nativeDialogs++;
        throw new Error("Unexpected second/native confirmation during E2E");
      };
    },
    resolve(run),
  );
}

async function poll(read, predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${message}: ${JSON.stringify(value)}`);
}

const state = () => page.evaluate(() => window.meetive.getState());
const detail = (id) =>
  page.evaluate((mid) => window.meetive.getMeeting(mid), id);

async function createMeeting(title) {
  await page.getByRole("button", { name: "새 회의", exact: true }).click();
  await page.getByPlaceholder("예: 서비스 기획 주간 회의").fill(title);
  await page.getByRole("radio", { name: /서버에서/ }).click();
  await page.getByRole("switch").uncheck();
  await page.getByRole("button", { name: "회의 만들기", exact: true }).click();
  await page.getByRole("button", { name: "녹음 시작", exact: true }).waitFor();
  const current = await state();
  const meeting = current.meetings.find((entry) => entry.title === title);
  assert.ok(meeting);
  assert.equal(meeting.stt_mode, "server");
  assert.equal(meeting.auto_summary, false);
  return meeting.id;
}

async function meetingDirectory(id) {
  const storage = (await state()).settings.storage_directory;
  for (const entry of await readdir(storage, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(storage, entry.name);
    const manifest = await readFile(
      join(directory, "manifest.json"),
      "utf8",
    ).catch(() => null);
    if (manifest && JSON.parse(manifest).meeting_id === id) return directory;
  }
  assert.fail(`Meeting directory not found for ${id}`);
}

async function controlLayout(filename) {
  const layout = await page.evaluate(() => {
    const controls = [
      ...document.querySelectorAll(
        ".capture-controls button, .capture-controls select",
      ),
    ].map((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        label: element.getAttribute("aria-label") || element.textContent.trim(),
        x: bounds.x,
        y: bounds.y,
        right: bounds.right,
        bottom: bounds.bottom,
        width: bounds.width,
        height: bounds.height,
      };
    });
    return {
      width: innerWidth,
      height: innerHeight,
      pageWidth: document.documentElement.scrollWidth,
      pageHeight: document.documentElement.scrollHeight,
      controls,
    };
  });
  assert.ok(
    layout.pageWidth <= layout.width + 1,
    "Meeting page must not overflow horizontally",
  );
  assert.ok(
    layout.pageHeight <= layout.height + 1,
    "Meeting page must fit vertically",
  );
  for (const bounds of layout.controls) {
    assert.ok(
      bounds.width > 0 && bounds.height > 0,
      `${bounds.label} is visible`,
    );
    assert.ok(
      bounds.x >= 0 && bounds.right <= layout.width + 1,
      `${bounds.label} fits horizontally`,
    );
    assert.ok(
      bounds.y >= 0 && bounds.bottom <= layout.height + 1,
      `${bounds.label} fits vertically`,
    );
  }
  await page.screenshot({ path: join(run, filename) });
  return layout;
}

try {
  await launch();
  const title = "예시 · 마이크 변경과 녹음 이어하기 시험";
  const id = await createMeeting(title);
  await page.getByRole("button", { name: "녹음 시작", exact: true }).click();
  const startedState = await poll(
    state,
    (value) => !!value.active_stream_id,
    "Recording did not start",
  );
  const firstStream = startedState.active_stream_id;
  await poll(
    () => detail(id),
    (value) => value.meeting.total_samples >= 16000,
    "AudioWorklet samples were not persisted",
  );
  const microphone = page.getByRole("combobox", { name: "녹음 마이크" });
  assert.equal(await microphone.isEnabled(), true);
  const devices = await page.evaluate(async () =>
    (await navigator.mediaDevices.enumerateDevices())
      .filter(
        (device) =>
          device.kind === "audioinput" && device.deviceId !== "default",
      )
      .map((device) => ({ id: device.deviceId, label: device.label })),
  );
  assert.ok(
    devices.length >= 2,
    "Chromium must expose two fake microphone inputs",
  );
  for (const device of devices.slice(0, 2)) {
    const before = (await detail(id)).meeting.total_samples;
    await microphone.selectOption(device.id);
    await poll(
      () => microphone.inputValue(),
      (value) => value === device.id,
      "Microphone selection was not applied",
    );
    await poll(
      () => detail(id),
      (value) => value.meeting.total_samples >= before + 8000,
      "Audio did not continue after the microphone switch",
    );
    assert.equal((await state()).active_stream_id, firstStream);
    assert.equal((await detail(id)).meeting.capture_state, "recording");
  }
  const activeLayout = await controlLayout("active-controls-1000x700.png");
  await page.getByRole("button", { name: "일시중지", exact: true }).click();
  const paused = await poll(
    () => detail(id),
    (value) => value.meeting.capture_state === "paused",
    "Pause state was not persisted",
  );
  assert.equal((await state()).active_stream_id, null);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(
    (await detail(id)).meeting.total_samples,
    paused.meeting.total_samples,
    "Paused capture must not append samples",
  );
  assert.equal(
    paused.gaps.length,
    0,
    "An intentional pause is not a missing recording error",
  );
  assert.equal(paused.pauses.length, 1);
  assert.equal(paused.pauses[0].end_ms, null);
  const pausedLayout = await controlLayout("paused-controls-1000x700.png");
  const selectedModel = (await state()).settings.model_status.profiles.find(
    (profile) => profile.tier === "light",
  );
  assert.ok(selectedModel);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page
    .locator(`input[name="local-model"][value="${selectedModel.id}"]`)
    .check();
  await page.getByRole("button", { name: "이 모델 사용", exact: true }).click();
  await poll(
    state,
    (value) =>
      value.settings.model_status.selected_model_id === selectedModel.id,
    "Local model choice was not saved",
  );
  await application.close();
  application = undefined;
  await launch();
  const restored = await detail(id);
  assert.equal(restored.meeting.capture_state, "paused");
  assert.equal(restored.meeting.total_samples, paused.meeting.total_samples);
  assert.equal(
    (await state()).settings.model_status.selected_model_id,
    selectedModel.id,
  );
  await page.locator(".meeting-card").filter({ hasText: title }).click();
  await page.getByRole("button", { name: "이어하기", exact: true }).click();
  const resumedState = await poll(
    state,
    (value) => !!value.active_stream_id,
    "Recording did not resume",
  );
  assert.notEqual(
    resumedState.active_stream_id,
    firstStream,
    "Resume must create a new recording stream",
  );
  await poll(
    () => detail(id),
    (value) =>
      value.meeting.total_samples >= paused.meeting.total_samples + 16000,
    "Resumed audio samples did not accumulate",
  );
  await page.getByRole("button", { name: "일시중지", exact: true }).click();
  await poll(
    () => detail(id),
    (value) => value.meeting.capture_state === "paused",
    "Second pause failed",
  );
  await page.getByRole("button", { name: "녹음 완료", exact: true }).click();
  const complete = await poll(
    () => detail(id),
    (value) => value.meeting.capture_state === "stopped",
    "Recording completion failed",
  );
  assert.equal(complete.gaps.length, 0);
  assert.equal(complete.pauses.length, 2);
  assert.ok(complete.pauses.every((pause) => pause.end_ms !== null));
  const retainedDirectory = await meetingDirectory(id);
  const db = new DatabaseSync(join(retainedDirectory, "meeting.sqlite"), {
    readOnly: true,
  });
  try {
    const streams = db
      .prepare("SELECT id,total_samples,state FROM streams ORDER BY start_ms")
      .all();
    assert.equal(streams.length, 2);
    assert.ok(
      streams.every(
        (stream) => stream.total_samples > 0 && stream.state !== "open",
      ),
    );
  } finally {
    db.close();
  }
  const manifest = JSON.parse(
    await readFile(join(retainedDirectory, "manifest.json"), "utf8"),
  );
  assert.ok(manifest.audio.length >= 2);
  for (const audio of manifest.audio) {
    const wav = await readFile(join(retainedDirectory, audio.path));
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.length, 44 + audio.samples * 2);
  }

  await page
    .getByRole("button", { name: "회의 목록으로", exact: true })
    .click();
  const cancelledId = await createMeeting("예시 · 삭제 동작 시험 전용 회의");
  await page.getByRole("button", { name: "녹음 시작", exact: true }).click();
  await poll(
    () => detail(cancelledId),
    (value) => value.meeting.total_samples >= 8000,
    "Cancel fixture did not record",
  );
  const cancelledDirectory = await meetingDirectory(cancelledId);
  await page.getByRole("button", { name: "녹음 취소", exact: true }).click();
  const confirm = page.getByRole("dialog");
  await confirm.getByRole("button", { name: "돌아가기", exact: true }).click();
  const cancelledBefore = (await detail(cancelledId)).meeting.total_samples;
  await poll(
    () => detail(cancelledId),
    (value) => value.meeting.total_samples > cancelledBefore,
    "Dismissing cancellation must preserve active recording",
  );
  assert.equal((await detail(cancelledId)).meeting.capture_state, "recording");
  await page.getByRole("button", { name: "녹음 취소", exact: true }).click();
  assert.equal(await page.getByRole("dialog").count(), 1);
  await confirm
    .getByRole("button", { name: "취소하고 모두 삭제", exact: true })
    .click();
  await poll(
    state,
    (value) => !value.meetings.some((meeting) => meeting.id === cancelledId),
    "Cancelled meeting remains in the library",
  );
  await poll(
    () =>
      access(cancelledDirectory).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ),
    (exists) => !exists,
    "Cancelled recording files remain after the recycle-bin operation",
  );
  await page.getByRole("button", { name: "새 회의", exact: true }).waitFor();
  const deletion = await application.evaluate(
    () => globalThis.__recordingControlsTest,
  );
  assert.deepEqual(deletion.trash, [cancelledDirectory]);
  assert.equal(deletion.nativeDialogs, 0);
  assert.equal((await state()).active_stream_id, null);
  const retained = await detail(id);
  assert.equal(retained.meeting.total_samples, complete.meeting.total_samples);
  assert.equal(retained.meeting.capture_state, "stopped");
  await access(retainedDirectory);

  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".model-profile").first().waitFor();
  assert.equal(await page.locator(".model-profile").count(), 3);
  assert.deepEqual((await state()).settings.model_status.profiles.map((profile) => profile.id), MODEL_CATALOG.map((model) => model.id));
  await page.locator(".local-model-settings").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(run, "model-profiles-1000x700.png") });
  await page
    .locator(".local-model-settings")
    .screenshot({ path: join(run, "model-profiles.png") });
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    kind: "real Electron + Chromium fake microphones + SQLite/WAV + fixture-only recycle bin",
    elapsed_seconds: (Date.now() - started) / 1000,
    retained_meeting_id: id,
    retained_samples: retained.meeting.total_samples,
    microphone_devices: devices,
    active_layout: activeLayout,
    paused_layout: pausedLayout,
    checks: [
      "record with no inference server configured",
      "switch between two fake microphone devices during recording",
      "same stream and increasing samples across microphone switches",
      "pause stops collection and persists a distinct pause interval",
      "paused state and local model selection survive restart",
      "resume creates a new stream and accumulates stored audio",
      "finish preserves both streams as valid WAV files",
      "dismissing cancellation keeps the microphone recording",
      "one confirmation moves only the cancelled fixture to the recycle bin",
      "another completed meeting remains unchanged",
      "three hardware-tier model cards",
      "all recording controls fit the minimum window size",
    ],
    not_tested: [
      "physical microphone drivers",
      "GPU inference",
      "long-running capture",
    ],
  };
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, artifacts: run }, null, 2));
} catch (error) {
  await page?.screenshot({ path: join(run, "failure.png") }).catch(() => {});
  console.error("Recording controls E2E artifacts:", run);
  throw error;
} finally {
  if (application) {
    // Close only this test's Electron instance, including failures while recording.
    await application
      .evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      })
      .catch(() => {});
    const timer = setTimeout(() => application.process().kill(), 10000);
    await application.close().catch(() => {});
    clearTimeout(timer);
  }
}
