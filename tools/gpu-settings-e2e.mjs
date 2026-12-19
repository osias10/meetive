import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { copyFile, link, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const run = resolve(".test-data", `gpu-settings-${Date.now()}`);
const profile = join(run, "profile");
await mkdir(profile, { recursive: true });
const executablePath = process.env.MEETIVE_E2E_EXECUTABLE;
const errors = [];
let application;
let page;
const settings = () =>
  page.evaluate(async () => (await window.meetive.getState()).settings);
const compute = () =>
  page.getByRole("combobox", { name: "로컬 연산 장치", exact: true });
const diagnosticButton = () =>
  page.getByRole("button", { name: "현재 모델 속도 확인", exact: true });
const refreshButton = () =>
  page.getByRole("button", { name: "장치 다시 찾기", exact: true });
const card = () => page.locator(".local-compute-settings");

async function poll(read, predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    result = await read();
    if (predicate(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${message}: ${JSON.stringify(result)}`);
}
async function launch() {
  const env = { ...process.env, MEETIVE_DATA_DIR: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: executablePath ? [] : ["."],
    env,
    timeout: 30000,
  });
  page = await application.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("button", { name: "설정", exact: true }).waitFor();
  await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 700),
  );
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await compute().waitFor();
  await poll(
    settings,
    (value) => !value.local_compute_status.probing,
    "Initial GPU probe did not finish",
    30000,
  );
}
async function close() {
  if (!application) return;
  const current = application;
  const timer = setTimeout(() => current.process().kill(), 10000);
  try {
    await current.close();
  } finally {
    clearTimeout(timer);
    application = undefined;
  }
}
const unrelated = (value) => ({
  server_url: value.server_url,
  has_api_key: value.has_api_key,
  summary_provider: value.summary_provider,
  vllm_url: value.vllm_url,
  vllm_model: value.vllm_model,
  has_vllm_api_key: value.has_vllm_api_key,
  summary_interval_seconds: value.summary_interval_seconds,
  storage_directory: value.storage_directory,
  last_stt_mode: value.last_stt_mode,
  model: value.model_status.selected_model_id,
});

try {
  await launch();
  const initial = await settings();
  assert.equal(initial.local_compute, "auto");
  assert.equal(initial.model_status.profiles.length, 5);
  assert.equal(await page.locator('input[name="local-model"]').count(), 5);
  assert.ok(
    initial.model_status.profiles.some(
      (model) => model.id === "whisper-medium-q5_0",
    ),
  );
  assert.ok(
    initial.model_status.profiles.some(
      (model) => model.id === "whisper-large-v3-turbo-q5_0",
    ),
  );
  assert.equal(
    await diagnosticButton().isDisabled(),
    true,
    "Missing local model must disable diagnostic",
  );
  const devices = initial.local_compute_status.devices;
  assert.equal(await compute().locator("option").count(), 2 + devices.length);
  await compute().selectOption("cpu");
  await poll(
    settings,
    (value) => value.local_compute === "cpu",
    "CPU preference was not saved",
  );
  assert.equal((await settings()).local_compute_status.backend, "cpu");
  assert.equal((await settings()).local_compute_status.active_device, "CPU");
  assert.equal(
    JSON.parse(await readFile(join(profile, "settings.json"), "utf8"))
      .localCompute,
    "cpu",
  );
  assert.deepEqual(unrelated(await settings()), unrelated(initial));
  const invalid = [
    null,
    42,
    {},
    "",
    "cuda",
    "gpu:0",
    "vulkan:",
    "vulkan:bad path",
    "vulkan:../file",
    `vulkan:${"x".repeat(193)}`,
    "vulkan:not-an-enumerated-device",
  ];
  for (const value of invalid) {
    assert.equal(
      await page.evaluate(async (preference) => {
        try {
          await window.meetive.setLocalCompute(preference);
          return false;
        } catch {
          return true;
        }
      }, value),
      true,
      `Invalid compute preference accepted: ${String(value)}`,
    );
    assert.equal((await settings()).local_compute, "cpu");
  }
  await refreshButton().click();
  await poll(
    settings,
    (value) => !value.local_compute_status.probing,
    "GPU refresh did not finish",
    30000,
  );
  assert.equal((await settings()).local_compute, "cpu");
  if (devices.length) {
    const device = devices[0];
    await compute().selectOption(`vulkan:${device.id}`);
    await poll(
      settings,
      (value) => value.local_compute === `vulkan:${device.id}`,
      "Enumerated GPU preference did not save",
    );
    assert.equal(
      (await settings()).local_compute_status.active_device,
      device.name,
    );
    assert.equal((await settings()).local_compute_status.backend, "vulkan");
    await close();
    await launch();
    assert.equal(
      (await settings()).local_compute,
      `vulkan:${device.id}`,
      "GPU stable ID must survive restart",
    );
    await compute().selectOption("cpu");
    await poll(
      settings,
      (value) => value.local_compute === "cpu",
      "Returning to CPU failed",
    );
  } else {
    await compute().selectOption("auto");
    await poll(
      settings,
      (value) => value.local_compute === "auto",
      "Automatic preference failed",
    );
    assert.equal((await settings()).local_compute_status.backend, "cpu");
    assert.ok(
      (await settings()).local_compute_status.reason,
      "Automatic CPU fallback needs an explanation",
    );
    await compute().selectOption("cpu");
    await poll(
      settings,
      (value) => value.local_compute === "cpu",
      "Returning to CPU failed",
    );
  }
  await close();
  await mkdir(join(profile, "models"), { recursive: true });
  const modelFile = "ggml-small-q5_1.bin";
  const modelSource = resolve(
    process.env.MEETIVE_E2E_MODEL_PATH || join("models", modelFile),
  );
  const modelDestination = join(profile, "models", modelFile);
  try {
    await link(modelSource, modelDestination);
  } catch {
    await copyFile(modelSource, modelDestination);
  }
  await launch();
  assert.equal(
    (await settings()).local_compute,
    "cpu",
    "CPU preference must survive restart",
  );
  await poll(
    settings,
    (value) => value.model_status.ready,
    "Fixture model was not ready",
    30000,
  );
  assert.equal(await diagnosticButton().isEnabled(), true);
  const beforeDiagnostic = unrelated(await settings());
  await diagnosticButton().click();
  await poll(
    settings,
    (value) => value.local_compute_status.diagnosing,
    "Diagnostic never entered running state",
  );
  assert.equal(await compute().isDisabled(), true);
  assert.equal(await refreshButton().isDisabled(), true);
  assert.ok(
    await page.locator('input[name="local-model"]').first().isDisabled(),
  );
  const diagnosticState = await poll(
    settings,
    (value) =>
      !value.local_compute_status.diagnosing &&
      value.local_compute_status.last_diagnostic !== null,
    "CPU diagnostic did not finish",
    180000,
  );
  const diagnostic = diagnosticState.local_compute_status.last_diagnostic;
  assert.equal(diagnostic.backend, "cpu");
  assert.equal(diagnostic.device_name, "CPU");
  assert.equal(diagnostic.model_id, "whisper-small-q5_1");
  assert.ok(diagnostic.audio_seconds > 0 && diagnostic.elapsed_seconds > 0);
  assert.ok(
    Number.isFinite(diagnostic.real_time_factor) &&
      diagnostic.real_time_factor > 0,
  );
  assert.ok(diagnostic.transcript.trim());
  assert.equal(diagnostic.passed, true);
  assert.deepEqual(unrelated(await settings()), beforeDiagnostic);
  await page
    .getByRole("region", { name: "로컬 속도 확인 결과", exact: true })
    .waitFor();

  const meeting = await page.evaluate(() =>
    window.meetive.createMeeting({
      title: "GPU 설정 잠금 검증",
      stt_mode: "local",
      auto_summary: false,
      glossary: [],
    }),
  );
  const recording = await page.evaluate(
    (id) => window.meetive.startCapture(id),
    meeting.meeting.id,
  );
  await poll(
    () => compute().isDisabled(),
    Boolean,
    "Capture did not lock compute setting",
  );
  assert.equal(await diagnosticButton().isDisabled(), true);
  for (const method of [
    "setLocalCompute",
    "refreshLocalDevices",
    "diagnoseLocalModel",
  ]) {
    assert.equal(
      await page.evaluate(async (methodName) => {
        try {
          await window.meetive[methodName](
            ...(methodName === "setLocalCompute" ? ["auto"] : []),
          );
          return false;
        } catch {
          return true;
        }
      }, method),
      true,
      `${method} must reject capture-time IPC`,
    );
  }
  await page.evaluate(
    (id) => window.meetive.stopCapture(id),
    recording.stream_id,
  );
  await poll(
    () => compute().isEnabled(),
    Boolean,
    "Capture stop did not release compute setting",
  );
  const layout = await card().evaluate((element) => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
    width: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  assert.ok(
    layout.document <= layout.viewport + 1 && layout.scroll <= layout.width + 1,
    "Compute settings must fit a 1000×700 window width",
  );
  await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 1100),
  );
  await card().scrollIntoViewIfNeeded();
  await card().screenshot({ path: join(run, "compute-settings.png") });
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    devices,
    gpu_selection_tested: devices.length > 0,
    diagnostic,
    layout,
    invalid_cases: invalid.length,
    checks: [
      "auto default, CPU and actual enumerated GPU options",
      "stable preference persistence and unrelated server/summary preference preservation",
      "five downloadable model cards including Medium and Large v3 Turbo",
      "invalid and missing-device preferences rejected",
      "real CPU bundled synthetic diagnostic, elapsed/audio ratio and result display",
      "capture and diagnostic locks for compute/model changes",
      "1000×700 layout without horizontal overflow",
    ],
    not_tested: [
      ...(devices.length
        ? []
        : [
            "manual GPU selection/restart; no verified GPU runtime was enumerated",
          ]),
      "real GPU diagnostic/inference performance; this test runs the diagnostic on CPU only",
      "real meeting accuracy or sustained real-time throughput",
    ],
    artifacts: run,
  };
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await page?.screenshot({ path: join(run, "failure.png") }).catch(() => {});
  console.error("GPU settings E2E artifacts:", run);
  throw error;
} finally {
  await close();
}
