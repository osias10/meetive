import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";

const root = process.cwd();
const directory = join(root, ".test-data", `dashboard-${Date.now()}`);
await mkdir(directory, { recursive: true });
const listener = createServer();
await new Promise((resolve, reject) =>
  listener.once("error", reject).listen(0, "127.0.0.1", resolve),
);
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const base = `http://127.0.0.1:${port}`;
const key = "dashboard-synthetic-test-key";
const username = "admin";
const password = "dashboard-test-password";
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(MEETIVE_|WHISPER_|LLM_|SUMMARY_|STT_|VLLM_)/.test(name),
  ),
);
Object.assign(env, {
  MEETIVE_MOCK: "1",
  MEETIVE_API_KEYS: key,
  MEETIVE_DASHBOARD_USER: username,
  MEETIVE_DASHBOARD_PASSWORD: password,
  MEETIVE_DASHBOARD_COOKIE_SECURE: "0",
  MEETIVE_ROLE: "all",
  MEETIVE_HOST: "127.0.0.1",
  MEETIVE_PORT: String(port),
});
const python =
  process.env.MEETIVE_DASHBOARD_PYTHON ||
  join(
    root,
    "services",
    "server",
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
const server = spawn(python, ["-m", "meeting_server.cli"], {
  cwd: join(root, "services", "server"),
  env,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let processError;
let serverOutput = "";
server.on("error", (error) => {
  processError = error;
});
server.stderr.on("data", (chunk) => {
  serverOutput += chunk;
});
server.stdout.on("data", (chunk) => {
  serverOutput += chunk;
});
let browser;
const errors = [];

async function poll(read, predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

try {
  await poll(
    async () => {
      if (processError) throw processError;
      if (server.exitCode !== null)
        throw new Error(`Mock server exited: ${serverOutput}`);
      return fetch(`${base}/health/live`)
        .then((response) => response.ok)
        .catch(() => false);
    },
    Boolean,
    "Mock server did not start",
  );
  const options = { headless: true };
  if (process.env.MEETIVE_DASHBOARD_BROWSER)
    options.executablePath = process.env.MEETIVE_DASHBOARD_BROWSER;
  else if (
    !existsSync(chromium.executablePath()) &&
    process.platform === "win32"
  )
    options.channel = "msedge";
  browser = await chromium.launch(options);
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1100 },
    deviceScaleFactor: 1,
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /Content Security Policy|Refused to/i.test(message.text())
    )
      errors.push(message.text());
  });
  await page.goto(base);
  assert.equal(new URL(page.url()).pathname, "/dashboard");
  await page.locator("#connect").waitFor({ state: "visible" });
  await poll(
    () => page.locator("#connect").isEnabled(),
    Boolean,
    "Login form did not initialize",
  );
  await page.locator("#username").fill(username);
  await page.locator("#password").fill("incorrect-password");
  await page.locator("#connect").click();
  await page.locator("#error").waitFor({ state: "visible" });
  assert.match(
    await page.locator("#error").innerText(),
    /아이디 또는 비밀번호/,
  );
  assert.equal(await page.locator("#dashboard").isVisible(), false);
  await page.locator("#password").fill(password);
  await page.locator("#connect").click();
  await page.locator("#dashboard").waitFor({ state: "visible" });
  assert.equal(await page.locator(".service-card").count(), 2);
  assert.equal(await page.locator("#total-completed").innerText(), "0");
  assert.equal(await page.locator("#password").inputValue(), "");
  assert.equal(await page.locator("#mock").isVisible(), true);
  const cookies = await page.context().cookies(base);
  const sessionCookie = cookies.find(
    (cookie) => cookie.name === "meetive_dashboard_session",
  );
  assert.ok(sessionCookie?.httpOnly && sessionCookie.sameSite === "Strict");
  await page.reload();
  await page.locator("#dashboard").waitFor({ state: "visible" });
  assert.equal(await page.locator("#auth").isVisible(), false);

  const summary = await fetch(`${base}/v1/summary`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      request_id: "dashboard-fixture",
      mode: "live",
      segments: [
        {
          id: "synthetic-segment",
          revision: 1,
          text: "대시보드 합성 시험입니다.",
          start_sample: 0,
          end_sample: 16000,
        },
      ],
      items: [],
      meeting_date: "2026-12-09",
      timezone: "Asia/Seoul",
      glossary: [],
    }),
  });
  assert.equal(summary.status, 200);
  // Wait for the automatic refresh, without clicking the refresh control.
  await poll(
    () => page.locator("#total-completed").innerText(),
    (value) => value === "1",
    "Automatic refresh did not update request counters",
    9000,
  );
  assert.match(
    await page.locator(".summary [data-field=state]").innerText(),
    /최근 요청 성공/,
  );
  await page.screenshot({
    path: join(directory, "desktop-mock.png"),
    fullPage: true,
  });

  const fixture = await fetch(`${base}/v1/status`, {
    headers: { Authorization: `Bearer ${key}` },
  }).then((response) => response.json());
  fixture.mock = false;
  fixture.role = "gateway";
  fixture.services.stt.mode = fixture.services.summary.mode = "external";
  fixture.services.stt.readiness_scope =
    fixture.services.summary.readiness_scope = "configuration";
  fixture.services.stt.model = "large-v3-turbo";
  fixture.services.stt.endpoint = "https://whisper.example.com/v1";
  fixture.services.summary.model = "meeting-summary";
  fixture.services.summary.endpoint = "https://llm.example.com/v1";
  fixture.services.summary.metrics.last_duration_ms = 1452;
  fixture.services.summary.metrics.average_duration_ms = 1452;
  let responseMode = "fixture";
  await page.route("**/v1/status", (route) =>
    responseMode === "offline"
      ? route.abort()
      : route.fulfill({ json: fixture }),
  );
  const refresh = async () => {
    await page.locator("#refresh").click();
    await poll(
      () => page.locator("#refresh").isEnabled(),
      Boolean,
      "Refresh did not finish",
    );
  };
  await refresh();
  assert.match(
    await page.locator(".stt [data-field=state]").innerText(),
    /연결 설정 완료/,
  );
  assert.equal(await page.locator("#mock").isVisible(), false);
  await page.screenshot({
    path: join(directory, "desktop-external.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: join(directory, "mobile-external.png"),
    fullPage: true,
  });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    "Mobile page overflows horizontally",
  );
  await page.setViewportSize({ width: 1440, height: 1100 });

  fixture.services.summary.model =
    '<img src="invalid" onerror="window.dashboardInjection=true">';
  fixture.services.summary.metrics.last_outcome = "error";
  fixture.services.summary.metrics.last_error_code = "SUMMARY_UNAVAILABLE";
  fixture.services.summary.metrics.failed = 1;
  fixture.overall = "attention";
  await refresh();
  assert.match(
    await page.locator(".summary [data-field=state]").innerText(),
    /최근 요청 실패/,
  );
  assert.equal(
    await page.locator(".summary [data-field=model]").textContent(),
    fixture.services.summary.model,
  );
  assert.equal(await page.locator(".summary img").count(), 0);
  assert.equal(await page.evaluate(() => window.dashboardInjection), undefined);
  fixture.services.summary = {
    kind: "summary",
    enabled: true,
    reachable: false,
    ready: false,
    mode: "unknown",
    readiness_scope: "unknown",
    metrics: null,
  };
  await refresh();
  assert.match(
    await page.locator(".summary [data-field=state]").innerText(),
    /서버 연결 불가/,
  );
  assert.equal(await page.locator("#total-completed").innerText(), "—");
  assert.equal(
    await page.locator(".stt [data-field=model]").innerText(),
    "large-v3-turbo",
  );
  responseMode = "offline";
  await refresh();
  assert.match(await page.locator("#overall-title").innerText(), /갱신이 지연/);
  assert.match(
    await page.locator("#error").innerText(),
    /마지막으로 확인한 정보/,
  );
  responseMode = "fixture";
  await refresh();
  assert.equal(await page.locator("#error").isVisible(), false);

  await page.locator("#logout").click();
  await page.locator("#auth").waitFor({ state: "visible" });
  assert.equal(await page.locator("#dashboard").isVisible(), false);
  assert.equal(await page.locator("#password").inputValue(), "");
  assert.equal(await page.locator(".service-card").count(), 0);
  assert.equal(
    (await page.context().cookies(base)).some(
      (cookie) => cookie.name === "meetive_dashboard_session",
    ),
    false,
  );
  await page.unroute("**/v1/status");
  await page.reload();
  await page.locator("#auth").waitFor({ state: "visible" });
  assert.equal(await page.locator("#dashboard").isVisible(), false);
  assert.deepEqual(
    await page.evaluate(() => [
      Object.keys(localStorage),
      Object.keys(sessionStorage),
    ]),
    [[], []],
  );
  await page.screenshot({ path: join(directory, "login.png"), fullPage: true });
  assert.deepEqual(errors, []);
  const result = {
    result: "passed",
    checks: [
      "username and password authentication",
      "session restoration after reload",
      "automatic refresh",
      "inference counters",
      "external readiness",
      "partial outage",
      "stale data and recovery",
      "safe text rendering",
      "logout",
      "no credential storage",
      "mobile layout",
      "no page or CSP errors",
    ],
    screenshots: directory,
  };
  await writeFile(
    join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  if (server.pid && server.exitCode === null) {
    if (process.platform === "win32")
      await promisify(execFile)(
        "taskkill",
        ["/PID", String(server.pid), "/T", "/F"],
        { windowsHide: true },
      ).catch(() => {});
    else server.kill("SIGTERM");
  }
}
