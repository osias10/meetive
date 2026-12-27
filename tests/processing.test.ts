import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { ProcessingTracker } from "../src/core/progress.ts";
import { MeetingStore } from "../src/core/store.ts";
import {
  durationLabel,
  processingView,
  remainingLabel,
  timeLabel,
  type AttachmentProgress,
} from "../src/shared/processing.ts";
import type { MeetingProcessing } from "../src/shared/contracts.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "meetive-processing-"));
  const opened: MeetingStore[] = [];
  t.after(() => {
    for (const s of opened) s.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-processing-"));
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  return (auto_summary = true) => {
    const s = new MeetingStore(join(root, `m${opened.length}`), {
      title: "진행 시험", stt_mode: "server", auto_summary, glossary: [],
    });
    opened.push(s);
    return s;
  };
}
/** Attaches `count` parts of 20 s each (continuous tone, cut by the planner's limit). */
function attach(store: MeetingStore, count: number) {
  const block = Buffer.alloc(20 * 32_000);
  for (let i = 0; i < block.length / 2; i++)
    block.writeInt16LE(Math.round(3000 * Math.sin(i * 0.2)), i * 2);
  const sid = store.startImport();
  for (let i = 0; i < count; i++) store.appendImport(sid, block);
  return sid;
}
type Task = NonNullable<ReturnType<MeetingStore["claimUnit"]>>;
const samplesOf = ({request}: Task) => request.owned_end_sample - request.owned_start_sample;
function accept(store: MeetingStore, {request}: Task) {
  assert.equal(store.acceptStt(request, {
    type: "result", job_id: request.job_id, attempt_generation: request.attempt_generation,
    segments: [{start_sample: request.owned_start_sample, end_sample: request.owned_end_sample, text: "발언", timing_precision_ms: 20}],
    model_info: {engine: "test", model: "test", revision: "test"},
  }), true);
}
const SECOND = 16_000;

test("recognition of an attached file reports position, start and a measured estimate", t => {
  const store = fixture(t)(false);
  let now = 1_000_000;
  const tracker = new ProcessingTracker(() => now);
  assert.equal(tracker.of(store, true), null);
  const sid = attach(store, 4);
  assert.deepEqual(store.speechBacklog, {total: 0, remaining: 0}, "an unfinished attachment is not a backlog");
  store.finishImport(sid);
  assert.deepEqual(tracker.of(store, true), {
    speech: {done_samples: 0, total_samples: 80 * SECOND, state: "waiting", started_at: null, remaining_ms: null},
    minutes: null,
  });
  for (let part = 1; part <= 4; part++) {
    const task = store.claimUnit()!;
    tracker.claimed(store);
    const running = tracker.of(store, true)!.speech!;
    assert.equal(running.state, "running");
    assert.equal(running.started_at, 1_000_000, "the start does not move with every part");
    assert.equal(running.done_samples, (part - 1) * 20 * SECOND);
    now += 4_750;
    accept(store, task);
    tracker.finished(store, samplesOf(task), true);
    now += 250;
    const after = tracker.of(store, true);
    if (part === 1) assert.equal(after!.speech!.remaining_ms, null, "20 s are too little to judge");
    // 4.75 s for the first part, then 5 s each including the wait for the next tick.
    if (part === 2) assert.equal(after!.speech!.remaining_ms, 9_750);
    if (part < 4) assert.equal(after!.speech!.state, "running", "no flicker between two parts");
    else assert.equal(after, null, "nothing is left without automatic minutes");
  }
});

test("failures are shown as retries, and parts given up do not hold the progress", t => {
  const store = fixture(t)(false);
  const tracker = new ProcessingTracker();
  store.finishImport(attach(store, 2));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const task = store.claimUnit()!;
    tracker.claimed(store);
    tracker.finished(store, samplesOf(task), false);
    store.failUnit(task.request, "인식 실패");
    store.db.exec("UPDATE units SET available_at=0");
    if (attempt < 3) {
      const speech = tracker.of(store, true)!.speech!;
      assert.equal(speech.state, "retrying");
      assert.equal(speech.done_samples, 0);
      assert.equal(speech.remaining_ms, null);
    }
  }
  assert.equal(tracker.of(store, true)!.speech!.done_samples, 20 * SECOND);
  const task = store.claimUnit()!;
  tracker.claimed(store);
  accept(store, task);
  tracker.finished(store, samplesOf(task), true);
  assert.equal(tracker.of(store, true), null);
});

test("only the meeting being served is running", t => {
  const make = fixture(t);
  const [first, second] = [make(false), make(false)];
  const tracker = new ProcessingTracker();
  for (const s of [first, second]) s.finishImport(attach(s, 2));
  first.claimUnit();
  tracker.claimed(first);
  assert.equal(tracker.of(first, true)!.speech!.state, "running");
  assert.equal(tracker.of(second, true)!.speech!.state, "waiting");
  assert.equal(tracker.idle(), true);
  assert.equal(tracker.idle(), false, "only the change is news");
  assert.equal(tracker.of(first, true)!.speech!.state, "waiting");
});

test("minutes follow recognition until they catch up, and later edits stay quiet", t => {
  const store = fixture(t)();
  let now = 5_000;
  const tracker = new ProcessingTracker(() => now);
  store.finishImport(attach(store, 1));
  const task = store.claimUnit()!;
  tracker.claimed(store);
  accept(store, task);
  tracker.finished(store, samplesOf(task), true);
  now = 6_000;
  assert.deepEqual(tracker.of(store, true), {speech: null, minutes: {fraction: 0, state: "waiting", started_at: 6_000}});
  const summary = store.prepareSummary()!;
  now = 7_000;
  assert.deepEqual(tracker.of(store, true)!.minutes, {fraction: 0, state: "running", started_at: 6_000});
  assert.equal(tracker.of(store, false), null, "missing summary settings have their own notice");
  assert.equal(store.acceptSummary(summary, {changes: [], model_info: {engine: "test", model: "test", revision: "test"}}), true);
  assert.equal(tracker.of(store, true), null);
  const segment = store.detail().segments[0]!;
  store.editSegment(segment.id, segment.revision, "고친 발언");
  assert.ok(store.minutesBacklog, "the correction is still summarized");
  assert.equal(tracker.of(store, true), null);
  store.requestSummary(true);
  tracker.minutesRequested(store);
  assert.equal(tracker.of(store, true)!.minutes!.started_at, 7_000);
});

test("minutes left from an earlier session are shown, counted from when they can start", t => {
  const store = fixture(t)();
  let now = 1_000;
  store.finishImport(attach(store, 1));
  accept(store, store.claimUnit()!);
  // A new tracker knows nothing about the recognition that led here.
  const tracker = new ProcessingTracker(() => now);
  assert.equal(tracker.of(store, true), null);
  tracker.minutesResumed(store);
  now = 2_000;
  assert.equal(tracker.of(store, false), null);
  // Nobody asks for the state while the settings are being filled in.
  now = 600_000;
  tracker.minutesResumed(store);
  assert.equal(tracker.of(store, true)!.minutes!.started_at, 600_000);
  now = 601_000;
  tracker.minutesResumed(store);
  assert.equal(tracker.of(store, true)!.minutes!.started_at, 600_000, "resuming does not restart the clock");

  const done = store.prepareSummary()!;
  store.acceptSummary(done, {changes: [], model_info: {engine: "test", model: "test", revision: "test"}});
  assert.equal(tracker.of(store, true), null);
  tracker.minutesResumed(store);
  assert.equal(tracker.of(store, true), null, "finished minutes stay quiet");
});

test("a part in progress when the recording stops stays visible but does not count for the speed", t => {
  const store = fixture(t)(false);
  let now = 0;
  const tracker = new ProcessingTracker(() => now);
  store.finishImport(attach(store, 4));
  const first = store.claimUnit()!;
  tracker.claimed(store);
  now = 50_000;
  tracker.reset(store);
  const speech = tracker.of(store, true)!.speech!;
  assert.equal(speech.state, "running");
  assert.equal(speech.started_at, 50_000, "the wait is counted from the end of the recording");
  now = 51_000;
  accept(store, first);
  tracker.finished(store, samplesOf(first), true);
  for (let part = 0; part < 2; part++) {
    now += 250;
    const task = store.claimUnit()!;
    tracker.claimed(store);
    now += 4_750;
    accept(store, task);
    tracker.finished(store, samplesOf(task), true);
    const after = tracker.of(store, true)!.speech!;
    // Two measured parts of 20 s in 5 s each; the first one is left out.
    assert.equal(after.remaining_ms, part ? 5_000 : null);
  }
  tracker.reset(store);
  assert.equal(tracker.of(store, true)!.speech!.state, "waiting", "between two parts nothing is running");
});

test("labels read naturally", () => {
  assert.deepEqual([0, 125_000, 3_725_000].map(timeLabel), ["00:00", "02:05", "1:02:05"]);
  assert.deepEqual([-5, 35_900, 60_000, 125_000, 3_600_000, 3_780_000].map(durationLabel),
    ["0초", "35초", "1분", "2분 5초", "1시간", "1시간 3분"]);
  assert.deepEqual([0, 59_000, 61_000, 3_601_000].map(remainingLabel),
    ["1분 이내 완료 예상", "1분 이내 완료 예상", "약 2분 남음", "약 1시간 1분 남음"]);
});

test("the view names the step, the position and the seconds", () => {
  const base = {waitingFor: null, now: 100_000};
  const attachment: AttachmentProgress = {
    phase: "decoding", fraction: 0, fileIndex: 1, fileCount: 1, fileName: "회의.m4a", startedAt: 93_000,
  };
  assert.equal(processingView(base), null);
  assert.deepEqual(processingView({...base, attachment}), {
    step: "audio", title: "파일 읽는 중", detail: "회의.m4a · 7초 경과", percent: null, active: true,
  });
  const second = processingView({...base, attachment: {...attachment, phase: "uploading", fraction: 0.426, fileIndex: 2, fileCount: 3}})!;
  assert.equal(second.title, "오디오 저장 중 · 42%");
  assert.equal(second.detail, "파일 2/3 · 회의.m4a · 7초 경과");
  assert.equal(processingView({...base, attachment: {...attachment, phase: "finishing", fraction: 1}})!.title, "첨부 마무리 중");

  const speech: NonNullable<MeetingProcessing["speech"]> = {
    done_samples: 750 * SECOND, total_samples: 2700 * SECOND, state: "running", started_at: 60_000, remaining_ms: 250_000,
  };
  const view = (patch: Partial<typeof speech>, extra = {}) =>
    processingView({...base, ...extra, processing: {speech: {...speech, ...patch}, minutes: null}})!;
  assert.deepEqual(view({}), {
    step: "speech", title: "음성 인식 중 · 27%", percent: 27, active: true,
    detail: "12:30 / 45:00 처리 · 40초 경과 · 약 5분 남음",
  });
  assert.equal(view({state: "retrying", remaining_ms: null}).title, "음성 인식 다시 시도 중 · 27%");
  assert.equal(view({done_samples: 2699.9 * SECOND}).percent, 99, "never complete before the end");
  assert.match(view({state: "waiting"}, {waitingFor: "stored"}).detail, /현재 구간이 끝나면/);
  assert.match(view({state: "waiting"}, {waitingFor: "recording"}).detail, /녹음 중인 다른 회의/);
  assert.match(view({state: "waiting"}, {waitingFor: "setup"}).detail, /설정을 마치면/);
  assert.match(view({state: "waiting"}, {waitingFor: "model"}).detail, /모델 설치가 끝나면/);
  assert.match(view({state: "waiting"}, {waitingFor: "device"}).detail, /처리 장치 확인이 끝나면/);
  assert.match(view({state: "waiting"}).detail, /곧 시작해요/);
  assert.equal(view({state: "waiting"}).active, false);

  assert.deepEqual(processingView({...base, processing: {speech: null, minutes: {fraction: 0, state: "running", started_at: 95_000}}}), {
    step: "minutes", title: "회의록 정리 중", detail: "5초 경과", percent: null, active: true,
  });
  assert.equal(processingView({...base, processing: {speech: null, minutes: {fraction: 0.5, state: "waiting", started_at: 95_000}}})!.detail,
    "5초 경과 · 다음 차례를 기다리고 있어요");
  assert.equal(processingView({...base, processing: {speech: null, minutes: {fraction: 0.5, state: "retrying", started_at: 0}}})!.title,
    "회의록 정리 다시 시도 중 · 50%");
});

test("cancelled work is not shown, and continued work starts a new measurement", t => {
  const store = fixture(t)();
  let now = 1_000;
  const tracker = new ProcessingTracker(() => now);
  store.finishImport(attach(store, 4));
  const task = store.claimUnit()!;
  tracker.claimed(store);
  now = 11_000;
  accept(store, task);
  tracker.finished(store, samplesOf(task), true);
  store.claimUnit();
  tracker.claimed(store);
  store.cancelProcessing();
  tracker.cancelled(store);
  assert.equal(tracker.of(store, true), null);
  tracker.minutesResumed(store);
  assert.equal(tracker.of(store, true), null, "a restart does not show it either");
  now = 500_000;
  store.resumeProcessing();
  tracker.minutesRequested(store);
  const waiting = tracker.of(store, true)!.speech!;
  assert.equal(waiting.done_samples, samplesOf(task));
  assert.deepEqual([waiting.state, waiting.started_at, waiting.remaining_ms], ["waiting", null, null]);
  store.claimUnit();
  tracker.claimed(store);
  assert.equal(tracker.of(store, true)!.speech!.started_at, 500_000);
});
