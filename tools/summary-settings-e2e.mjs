import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const run = join(root, ".test-data", `summary-settings-${Date.now()}`);
const mainData = join(run, "normal");
await mkdir(mainData, { recursive: true });
const executablePath = process.env.MEETIVE_E2E_EXECUTABLE;
const errors = [];
const started = Date.now();
let application;
let page;

async function launch(directory) {
  const env = { ...process.env, MEETIVE_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: executablePath ? [] : ["."],
    env,
    timeout: 30000,
  });
  page = await application.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("button", { name: "새 회의", exact: true }).waitFor();
  await application.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1000, 700);
  });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page
    .getByRole("spinbutton", { name: "자동 요약 주기(초)", exact: true })
    .waitFor();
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

async function poll(read, predicate, message) {
  const deadline = Date.now() + 15000;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${message}: ${JSON.stringify(value)}`);
}

const settings = () =>
  page.evaluate(async () => (await window.meetive.getState()).settings);
const unrelated = (value) => ({
  server_url: value.server_url,
  has_api_key: value.has_api_key,
  storage_directory: value.storage_directory,
  last_stt_mode: value.last_stt_mode,
  selected_model_id: value.model_status.selected_model_id,
});
const input = () =>
  page.getByRole("spinbutton", { name: "자동 요약 주기(초)", exact: true });
const save = () =>
  page.getByRole("button", { name: "요약 주기 저장", exact: true });

try {
  await launch(mainData);
  assert.equal((await settings()).summary_interval_seconds, 30);
  assert.equal(await input().inputValue(), "30");
  assert.equal(await input().getAttribute("min"), "10");
  assert.equal(await input().getAttribute("max"), "600");
  assert.equal(await input().getAttribute("step"), "1");
  const initial = unrelated(await settings());
  await input().fill("45");
  await save().click();
  await poll(
    settings,
    (value) => value.summary_interval_seconds === 45,
    "Interval-only save without a server failed",
  );
  assert.deepEqual(unrelated(await settings()), initial);

  // All values belong to this isolated fixture; no server request is made.
  await page.evaluate(() =>
    window.meetive.saveSettings({
      server_url: "https://summary-settings-e2e.invalid",
      api_key: "summary-settings-e2e-fixture-key",
      last_stt_mode: "local",
    }),
  );
  const modelId = (await settings()).model_status.profiles.find(
    (profile) => profile.tier === "light",
  ).id;
  await page.evaluate((id) => window.meetive.selectModel(id), modelId);
  const before = unrelated(await settings());
  assert.equal(before.server_url, "https://summary-settings-e2e.invalid");
  assert.equal(before.has_api_key, true);
  assert.equal(before.last_stt_mode, "local");
  assert.equal(before.selected_model_id, modelId);
  await input().fill("75");
  await save().click();
  await poll(
    settings,
    (value) => value.summary_interval_seconds === 75,
    "75-second UI setting was not saved",
  );
  assert.deepEqual(unrelated(await settings()), before);

  const invalidUi = ["9", "601", "", "30.5"];
  for (const value of invalidUi) {
    await input().fill(value);
    if (await save().isEnabled()) {
      assert.equal(
        await input().evaluate((element) => element.checkValidity()),
        false,
        `Invalid UI value ${JSON.stringify(value)} must not submit`,
      );
      await save().click();
    }
    assert.equal((await settings()).summary_interval_seconds, 75);
    assert.deepEqual(unrelated(await settings()), before);
  }
  await input().fill("75");

  const invalidIpc = [9, 601, "", 30.5, "75", null, -1, NaN, Infinity, {}];
  for (const value of invalidIpc) {
    const rejected = await page.evaluate(async (interval) => {
      try {
        await window.meetive.saveSettings({
          summary_interval_seconds: interval,
          server_url: "https://must-not-be-saved.invalid",
          last_stt_mode: "server",
        });
        return false;
      } catch {
        return true;
      }
    }, value);
    assert.equal(
      rejected,
      true,
      `IPC must reject invalid interval ${String(value)}`,
    );
    assert.equal((await settings()).summary_interval_seconds, 75);
    assert.deepEqual(
      unrelated(await settings()),
      before,
      "Rejected input must not partially change other preferences",
    );
  }

  const card = page
    .locator(".settings-card")
    .filter({
      has: page.getByRole("heading", { name: "자동 요약", exact: true }),
    });
  await card.scrollIntoViewIfNeeded();
  const layout = await card.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const controls = [...element.querySelectorAll("input,button")].map(
      (control) => {
        const box = control.getBoundingClientRect();
        return {
          label:
            control.getAttribute("aria-label") || control.textContent.trim(),
          x: box.x,
          y: box.y,
          right: box.right,
          bottom: box.bottom,
        };
      },
    );
    return {
      width: innerWidth,
      height: innerHeight,
      documentWidth: document.documentElement.scrollWidth,
      cardWidth: bounds.width,
      cardScrollWidth: element.scrollWidth,
      cardClientWidth: element.clientWidth,
      controls,
    };
  });
  assert.ok(
    layout.documentWidth <= layout.width + 1,
    "Settings must not overflow horizontally",
  );
  assert.ok(
    layout.cardScrollWidth <= layout.cardClientWidth + 1,
    "Summary settings card must not overflow",
  );
  for (const control of layout.controls) {
    assert.ok(
      control.x >= 0 && control.right <= layout.width + 1,
      `${control.label} fits horizontally`,
    );
    assert.ok(
      control.y >= 0 && control.bottom <= layout.height + 1,
      `${control.label} fits vertically`,
    );
  }
  await page.screenshot({ path: join(run, "summary-settings-1000x700.png") });
  await card.screenshot({ path: join(run, "summary-settings-card.png") });
  await close();

  await launch(mainData);
  assert.equal((await settings()).summary_interval_seconds, 75);
  assert.equal(await input().inputValue(), "75");
  assert.deepEqual(unrelated(await settings()), before);
  await close();

  const corruptData = join(run, "invalid-on-disk");
  await mkdir(corruptData, { recursive: true });
  await writeFile(
    join(corruptData, "settings.json"),
    JSON.stringify({ summaryIntervalSeconds: "75" }),
  );
  await launch(corruptData);
  assert.equal(
    (await settings()).summary_interval_seconds,
    30,
    "Invalid persisted interval type must fall back to 30 seconds",
  );
  assert.equal(await input().inputValue(), "30");
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    kind: "real Electron UI + main IPC + persisted local settings",
    elapsed_seconds: (Date.now() - started) / 1000,
    saved_interval_seconds: 75,
    invalid_ui_cases: invalidUi,
    invalid_ipc_case_count: invalidIpc.length,
    layout,
    checks: [
      "default 30-second interval and 10–600 integer input limits",
      "save interval without configuring an inference server",
      "75-second setting preserves server, key, mode, storage and selected model",
      "UI blocks out-of-range, empty and fractional input",
      "IPC rejects invalid types and values without partial preference changes",
      "75-second value survives application restart",
      "malformed persisted interval resets to 30 seconds",
      "summary controls fit a 1000×700 window without horizontal overflow",
    ],
    not_tested: ["live inference scheduling; covered by worker tests"],
  };
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, artifacts: run }, null, 2));
} catch (error) {
  await page?.screenshot({ path: join(run, "failure.png") }).catch(() => {});
  console.error("Summary settings E2E artifacts:", run);
  throw error;
} finally {
  await close();
}
