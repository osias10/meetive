import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

const run = join(process.cwd(), ".test-data", `vllm-settings-${Date.now()}`);
const directory = join(run, "profile");
await mkdir(directory, { recursive: true });
const executablePath = process.env.MEETIVE_E2E_EXECUTABLE;
const started = Date.now();
const errors = [];
const calls = [];
const secret = "vllm-e2e-isolated-fixture-key";
const meetingSentinel = "LOCAL_MEETING_MUST_NOT_ENTER_CONNECTION_PROBE";
let authorization = "";
let failureStatus = 0;
let application;
let page;

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const body = raw ? JSON.parse(raw) : null;
  calls.push({
    path: request.url,
    auth: request.headers.authorization || "",
    body,
  });
  response.setHeader("Content-Type", "application/json");
  if (
    failureStatus ||
    (request.headers.authorization || "") !== authorization
  ) {
    response.statusCode = failureStatus || 401;
    response.end(
      JSON.stringify({ error: { message: `fixture failure ${secret}` } }),
    );
  } else if (request.url === "/internal/vllm/v1/models") {
    response.end(
      JSON.stringify({
        data: [{ id: "meeting-fixture" }, { id: "manual-fixture" }],
      }),
    );
  } else if (request.url === "/internal/vllm/tokenize") {
    response.end(JSON.stringify({ count: 100, max_model_len: 8192 }));
  } else if (request.url === "/internal/vllm/v1/chat/completions") {
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify({ changes: [] }) },
          },
        ],
      }),
    );
  } else {
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { message: "unexpected endpoint" } }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/internal/vllm`;

async function launch() {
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
  await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 700),
  );
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await provider().waitFor();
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
const provider = () =>
  page.getByRole("combobox", { name: "요약 연결 방식", exact: true });
const url = () =>
  page.getByRole("textbox", { name: "vLLM 서버 주소", exact: true });
const model = () =>
  page.getByRole("combobox", { name: "vLLM 모델 ID", exact: true });
const key = () => page.getByLabel("vLLM API 키", { exact: true });
const save = () =>
  page.getByRole("button", { name: "요약 연결 저장", exact: true });
const connection = () =>
  page.getByRole("button", { name: "요약 연결 확인", exact: true });
const list = () =>
  page.getByRole("button", { name: "모델 목록 불러오기", exact: true });
const card = () => page.locator(".summary-connection-settings");
const status = () => card().getByRole("status");
const stable = (value) => ({
  summary_provider: value.summary_provider,
  vllm_url: value.vllm_url,
  vllm_model: value.vllm_model,
  has_vllm_api_key: value.has_vllm_api_key,
  server_url: value.server_url,
  has_api_key: value.has_api_key,
  summary_interval_seconds: value.summary_interval_seconds,
  last_stt_mode: value.last_stt_mode,
  storage_directory: value.storage_directory,
  selected_model_id: value.model_status.selected_model_id,
});

try {
  await launch();
  assert.equal((await settings()).summary_provider, "meetive");
  assert.equal(await provider().inputValue(), "meetive");
  const sentinelMeeting = await page.evaluate(
    (title) =>
      window.meetive.createMeeting({
        title,
        stt_mode: "local",
        auto_summary: false,
        glossary: [title],
      }),
    meetingSentinel,
  );
  const before = await settings();
  await provider().selectOption("vllm");
  await url().fill(`${base}/v1/`);
  assert.equal(await list().isDisabled(), true);
  await save().click();
  await poll(
    settings,
    (value) => value.summary_provider === "vllm" && value.vllm_url === base,
    "Direct provider URL was not normalized/saved",
  );
  assert.equal((await settings()).server_url, "");
  assert.equal((await settings()).has_api_key, false);
  assert.equal(
    await connection().isDisabled(),
    true,
    "Connection test waits for selected model",
  );
  // Hidden unsaved direct fields must not block returning to Meetive.
  await url().fill("not a valid URL");
  await model().fill("unsaved-model");
  await key().fill("unsaved-key");
  await provider().selectOption("meetive");
  await save().click();
  await poll(
    settings,
    (value) => value.summary_provider === "meetive",
    "Hidden invalid vLLM URL blocked saving Meetive provider",
  );
  assert.equal((await settings()).vllm_url, base);
  assert.equal((await settings()).vllm_model, "");
  assert.equal((await settings()).has_vllm_api_key, false);
  await provider().selectOption("vllm");
  assert.equal(await url().inputValue(), base);
  assert.equal(await model().inputValue(), "");
  assert.equal(await key().inputValue(), "");
  await save().click();
  await poll(
    settings,
    (value) => value.summary_provider === "vllm",
    "Returning to saved direct provider failed",
  );

  const setupNotice = () =>
    page.getByRole("status", { name: "요약 연결 설정 필요", exact: true });
  await page
    .locator(".recent-item")
    .filter({ hasText: meetingSentinel })
    .click();
  await page
    .getByRole("heading", { name: meetingSentinel, exact: true })
    .waitFor();
  assert.equal(
    await setupNotice().count(),
    0,
    "Auto-summary disabled with no explicit request should not require setup",
  );
  await page.evaluate(
    (id) => window.meetive.requestSummary(id, false),
    sentinelMeeting.meeting.id,
  );
  await setupNotice().waitFor();
  assert.match(await setupNotice().innerText(), /vLLM 모델을 선택하세요/);
  await setupNotice().getByRole("button", { name: "요약 설정 열기" }).click();
  await provider().waitFor();
  const autoTitle = "자동 요약 연결 안내 시험";
  await page.evaluate(
    (title) =>
      window.meetive.createMeeting({
        title,
        stt_mode: "local",
        auto_summary: true,
        glossary: [],
      }),
    autoTitle,
  );
  await page.locator(".recent-item").filter({ hasText: autoTitle }).click();
  await page.getByRole("heading", { name: autoTitle, exact: true }).waitFor();
  await setupNotice().waitFor();
  await setupNotice().getByRole("button", { name: "요약 설정 열기" }).click();
  await provider().waitFor();
  await list().click();
  await poll(
    () => page.locator("#summary-vllm-models option").allTextContents(),
    () => calls.some((call) => call.path.endsWith("/v1/models")),
    "Model listing was not requested",
  );
  await poll(
    () =>
      page
        .locator("#summary-vllm-models option")
        .evaluateAll((options) => options.map((option) => option.value)),
    (ids) => ids.includes("meeting-fixture"),
    "Model options missing",
  );
  await model().fill("meeting-fixture");
  await save().click();
  await poll(
    settings,
    (value) => value.vllm_model === "meeting-fixture",
    "Model choice not saved",
  );
  await page.locator(".recent-item").filter({ hasText: autoTitle }).click();
  await page.getByRole("heading", { name: autoTitle, exact: true }).waitFor();
  assert.equal(
    await setupNotice().count(),
    0,
    "A saved direct URL/model must dismiss setup notice without requiring an API key",
  );
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await provider().waitFor();
  await connection().click();
  await poll(
    () => status().textContent(),
    (value) => value?.includes("vLLM 연결됨"),
    "Unauthenticated vLLM probe failed",
  );
  assert.deepEqual(
    calls.slice(-3).map((call) => call.path),
    [
      "/internal/vllm/v1/models",
      "/internal/vllm/tokenize",
      "/internal/vllm/v1/chat/completions",
    ],
  );
  assert.equal(calls.at(-1).auth, "");
  assert.equal(calls.at(-1).body.response_format.type, "json_schema");
  assert.equal(calls.at(-1).body.max_tokens, 1024);
  assert.equal(JSON.stringify(calls).includes(meetingSentinel), false);

  await key().fill(secret);
  await model().fill("manual-fixture");
  await save().click();
  await poll(
    settings,
    (value) => value.has_vllm_api_key && value.vllm_model === "manual-fixture",
    "Optional key and manual model not saved",
  );
  authorization = `Bearer ${secret}`;
  await connection().click();
  await poll(
    () => status().textContent(),
    (value) => value?.includes("vLLM 연결됨"),
    "Authenticated probe failed",
  );
  assert.equal(calls.at(-1).auth, authorization);
  assert.equal(calls.at(-1).body.model, "manual-fixture");
  assert.equal(await key().inputValue(), "");
  assert.equal(
    JSON.stringify(await settings()).includes(secret),
    false,
    "Saved key must not enter renderer state",
  );
  const prefsWithKey = await readFile(join(directory, "settings.json"), "utf8");
  assert.equal(
    prefsWithKey.includes(secret),
    false,
    "Key must not be persisted as plaintext",
  );
  assert.ok(JSON.parse(prefsWithKey).encryptedVllmKey);
  assert.equal((await settings()).storage_directory, before.storage_directory);
  assert.equal(
    (await settings()).model_status.selected_model_id,
    before.model_status.selected_model_id,
  );
  const valid = stable(await settings());

  const invalidPatches = [
    { summary_provider: "openai" },
    { summary_provider: null },
    { vllm_url: "file:///secret" },
    { vllm_url: "https://user:secret@example.com" },
    { vllm_url: `${base}?key=secret` },
    { vllm_url: `${base}#secret` },
    { vllm_model: "a\nmodel" },
    { vllm_model: 42 },
    { vllm_api_key: "bad\nkey" },
    { vllm_api_key: null },
  ];
  for (const patch of invalidPatches) {
    const rejected = await page.evaluate(async (invalid) => {
      try {
        await window.meetive.saveSettings({
          last_stt_mode: "local",
          summary_interval_seconds: 87,
          ...invalid,
        });
        return false;
      } catch {
        return true;
      }
    }, patch);
    assert.equal(
      rejected,
      true,
      `Invalid patch accepted: ${JSON.stringify(patch)}`,
    );
    assert.deepEqual(
      stable(await settings()),
      valid,
      "Invalid patch partially saved another setting",
    );
  }

  failureStatus = 401;
  await connection().click();
  await poll(
    () => status().getAttribute("class"),
    (value) => value?.includes("failed"),
    "Authentication failure was not shown",
  );
  assert.equal(
    (await status().textContent()).includes(secret),
    false,
    "Raw upstream errors must not expose key",
  );
  assert.deepEqual(stable(await settings()), valid);
  failureStatus = 503;
  await list().click();
  await poll(
    () => status().getAttribute("class"),
    (value) => value?.includes("failed"),
    "Unavailable server failure was not shown",
  );
  assert.deepEqual(stable(await settings()), valid);
  failureStatus = 0;

  await card().scrollIntoViewIfNeeded();
  const layout = await card().evaluate((element) => ({
    viewportWidth: innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    cardWidth: element.clientWidth,
    contentWidth: element.scrollWidth,
    controls: [...element.querySelectorAll("input,select,button")].map(
      (control) => {
        const box = control.getBoundingClientRect();
        return {
          label:
            control.getAttribute("aria-label") || control.textContent.trim(),
          left: box.left,
          right: box.right,
          width: box.width,
        };
      },
    ),
  }));
  assert.ok(layout.documentWidth <= layout.viewportWidth + 1);
  assert.ok(layout.contentWidth <= layout.cardWidth + 1);
  assert.ok(
    layout.controls.every(
      (control) =>
        control.left >= 0 &&
        control.right <= layout.viewportWidth + 1 &&
        control.width > 40,
    ),
  );
  await page.screenshot({ path: join(run, "vllm-settings-1000x700.png") });
  await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 1200),
  );
  await card().scrollIntoViewIfNeeded();
  await card().screenshot({ path: join(run, "vllm-settings-card.png") });
  await close();

  await launch();
  assert.deepEqual(
    stable(await settings()),
    valid,
    "Provider, model and encrypted key must survive restart",
  );
  assert.equal(await provider().inputValue(), "vllm");
  assert.equal(await url().inputValue(), base);
  assert.equal(await model().inputValue(), "manual-fixture");
  assert.equal(await key().inputValue(), "");
  await connection().click();
  await poll(
    () => status().textContent(),
    (value) => value?.includes("vLLM 연결됨"),
    "Saved encrypted key was not restored",
  );
  assert.equal(calls.at(-1).auth, authorization);

  await page
    .getByRole("button", { name: "저장된 vLLM 키 삭제", exact: true })
    .click();
  await poll(
    settings,
    (value) => !value.has_vllm_api_key,
    "Saved key was not removed",
  );
  assert.equal(
    JSON.parse(await readFile(join(directory, "settings.json"), "utf8"))
      .encryptedVllmKey,
    "",
  );
  authorization = "";
  await connection().click();
  await poll(
    () => status().textContent(),
    (value) => value?.includes("vLLM 연결됨"),
    "Key-free probe after deletion failed",
  );
  assert.equal(calls.at(-1).auth, "");
  await close();

  await launch();
  assert.equal((await settings()).has_vllm_api_key, false);
  assert.equal((await settings()).summary_provider, "vllm");
  await connection().click();
  await poll(
    () => status().textContent(),
    (value) => value?.includes("vLLM 연결됨"),
    "Key deletion did not survive restart",
  );
  assert.equal(calls.at(-1).auth, "");
  assert.equal(JSON.stringify(calls).includes(meetingSentinel), false);
  assert.equal(
    calls.some((call) => !call.path.startsWith("/internal/vllm/")),
    false,
    "No gateway request should be made",
  );
  assert.deepEqual(errors, []);

  const report = {
    passed: true,
    elapsed_seconds: (Date.now() - started) / 1000,
    kind: "real Electron UI + main IPC + encrypted persisted settings + synthetic HTTP vLLM",
    invalid_ipc_cases: invalidPatches.length,
    request_count: calls.length,
    layout,
    checks: [
      "default Meetive provider migrates to vLLM without a gateway URL/key",
      "switching to Meetive discards invalid unsaved hidden direct fields and preserves stored vLLM config",
      "incomplete direct summary settings show a separate meeting notice for automatic and explicit summary requests",
      "HTTP proxy prefix and optional trailing /v1 normalized",
      "model listing with no selected model, listed choice and manual model ID",
      "model listing/tokenization/JSON generation connection probe uses synthetic data only",
      "optional API key encryption, no renderer-state disclosure, restart restoration",
      "explicit key deletion and no-auth behavior persist across restart",
      "invalid IPC patches rejected atomically and server errors preserve settings",
      "provider/model/key controls fit 1000×700 window width without overflow",
    ],
    not_tested: [
      "actual vLLM model/GPU inference; no real endpoint supplied",
      "local STT inference; summary scheduling covered separately",
    ],
  };
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, artifacts: run }, null, 2));
} catch (error) {
  await page?.screenshot({ path: join(run, "failure.png") }).catch(() => {});
  console.error("vLLM settings E2E artifacts:", run);
  throw error;
} finally {
  await close();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
