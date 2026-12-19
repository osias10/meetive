import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { mkdir, copyFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
const root = process.cwd(),
  run = join(root, ".test-data", "e2e-" + Date.now());
await mkdir(join(run, "models"), { recursive: true });
const model = "ggml-small-q5_1.bin";
assert.ok(
  (await readdir(join(root, "models"))).includes(model),
  "Run node tools/model-download.mjs models before the real CPU E2E.",
);
await copyFile(join(root, "models", model), join(run, "models", model));
const env = { ...process.env, MEETIVE_DATA_DIR: run };
delete env.ELECTRON_RUN_AS_NODE;
const args = [
  ".",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--use-file-for-fake-audio-capture=" +
    resolve("native/downloads/synthetic-korean.wav"),
];
const packagedExecutable = process.env.MEETIVE_E2E_EXECUTABLE;
const launch = () =>
  electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    args: packagedExecutable ? args.slice(1) : args,
    env,
    timeout: 30000,
  });
let application = await launch();
const errors = [];
let meetingId;
const started = Date.now();
try {
  const page = await application.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "새 회의", exact: true }).waitFor();
  await page.getByRole("button", { name: "새 회의", exact: true }).click();
  await page
    .getByPlaceholder("예: 서비스 기획 주간 회의")
    .fill("오프라인 CPU 통합 시험");
  await page
    .getByRole("radio", { name: "이 PC에서 오프라인에서도 자막 생성" })
    .click();
  await page.getByRole("switch").uncheck();
  await page.getByRole("button", { name: "회의 만들기", exact: true }).click();
  await page.getByRole("button", { name: "녹음 시작", exact: true }).click();
  await page
    .getByRole("button", { name: "녹음 종료", exact: true })
    .waitFor({ timeout: 15000 });
  await page.waitForTimeout(10500);
  await page.getByRole("button", { name: "녹음 종료", exact: true }).click();
  await page
    .getByRole("button", { name: "녹음 완료", exact: true })
    .waitFor({ timeout: 15000 });
  const state = await page.evaluate(() => window.meetive.getState());
  meetingId = state.meetings[0].id;
  assert.equal(state.meetings[0].stt_mode, "local");
  assert.equal(state.meetings[0].auto_summary, false);
  assert.ok(state.meetings[0].total_samples >= 16000 * 9);
  const deadline = Date.now() + 120000;
  while (
    (await page.evaluate((mid) => window.meetive.getMeeting(mid), meetingId))
      .meeting.pending_units > 0
  ) {
    assert.ok(
      Date.now() < deadline,
      "CPU transcription did not drain within 120 seconds.",
    );
    await page.waitForTimeout(250);
  }
  const detail = await page.evaluate(
    (mid) => window.meetive.getMeeting(mid),
    meetingId,
  );
  assert.ok(
    detail.segments.length,
    "Real whisper.cpp must produce transcript segments.",
  );
  const first = detail.segments[0];
  assert.ok(
    detail.segments.every(
      (segment) => !/\[_TT_\d+\]|\[_BEG_\]|<\|[^>]*\|>/.test(segment.text),
    ),
    "Model control tokens must not appear in displayed captions.",
  );
  await page.evaluate(
    ({ mid, s }) =>
      window.meetive.editSegment(mid, s.id, s.revision, s.text + " [검토]"),
    { mid: meetingId, s: first },
  );
  const wav = await page.evaluate(
    async ({ mid, sid }) =>
      Array.from((await window.meetive.getAudioClip(mid, sid)).slice(0, 44)),
    { mid: meetingId, sid: first.id },
  );
  assert.equal(Buffer.from(wav).toString("ascii", 0, 4), "RIFF");
  await page.screenshot({ path: join(run, "meeting.png"), fullPage: true });
  await application.close();
  application = await launch();
  const restored = await application.firstWindow();
  await restored
    .getByRole("button", { name: "새 회의", exact: true })
    .waitFor();
  const after = await restored.evaluate(
    (mid) => window.meetive.getMeeting(mid),
    meetingId,
  );
  assert.equal(after.meeting.total_samples, detail.meeting.total_samples);
  assert.equal(after.segments[0].revision, first.revision + 1);
  assert.equal(after.meeting.pending_units, 0);
  assert.ok(after.segments[0].text.endsWith("[검토]"));
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    kind: "real Electron + fake microphone + actual whisper.cpp CPU",
    elapsed_seconds: (Date.now() - started) / 1000,
    samples: after.meeting.total_samples,
    segments: after.segments.length,
    checks: [
      "UI creation",
      "local STT selection",
      "automatic summary off",
      "AudioWorklet capture and flush",
      "WAV disk persistence",
      "real CPU transcript",
      "caption control-token filtering",
      "revision edit",
      "evidence playback WAV",
      "restart persistence",
    ],
    not_tested: ["physical microphone", "GPU inference", "long-run latency"],
  };
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, artifacts: run }, null, 2));
} catch (error) {
  console.error(error);
  const page = (await application.windows())[0];
  if (page)
    await page.screenshot({ path: join(run, "failure.png") }).catch(() => {});
  console.error("E2E artifacts:", run);
  throw error;
} finally {
  const timer = setTimeout(() => application.process().kill(), 10000);
  await application.close().catch(() => {});
  clearTimeout(timer);
}
