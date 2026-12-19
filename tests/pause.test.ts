import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { MeetingStore } from "../src/core/store.ts";
import { exportBundle, importBundle } from "../src/core/bundle.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "meetive-pause-"));
  const opened = new Set<MeetingStore>();
  const store = new MeetingStore(join(root, "meeting"), {
    title: "일시중지 시험", stt_mode: "local", auto_summary: false, glossary: [],
  });
  opened.add(store);
  t.after(() => {
    for (const s of opened) s.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-pause-"));
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  return {
    root, store,
    close(s: MeetingStore) { s.close(); opened.delete(s); },
    open(path = store.directory) { const s = new MeetingStore(path); opened.add(s); s.recover(); return s; },
  };
}
const pcm = (samples = 8_000) => Buffer.alloc(samples * 2, 25);
function recognizeAll(store: MeetingStore) {
  for (let task = store.claimUnit(); task; task = store.claimUnit()) {
    assert.equal(store.acceptStt(task.request, {
      type: "result", job_id: task.request.job_id, attempt_generation: task.request.attempt_generation,
      segments: [], model_info: {engine: "test", model: "test", revision: "test"},
    }), true);
  }
}

test("pause seals the final short PCM frame and resume preserves intentional wall-clock time", t => {
  const {store} = fixture(t);
  const epoch = Date.parse("2026-10-10T00:00:00Z");
  let wall = epoch;
  t.mock.method(Date, "now", () => wall);
  store.setMeta("meeting", {...store.getMeta<Record<string, unknown>>("meeting"), started_at: new Date(epoch).toISOString()});
  const first = store.start();
  store.append(first, pcm());
  store.append(first, pcm(333));
  store.pause(first);
  assert.equal(store.meeting.capture_state, "paused");
  assert.equal(store.meeting.ended_at, null);
  assert.equal(store.meeting.total_samples, 8_333);
  assert.deepEqual(store.detail().gaps, []);
  assert.deepEqual(store.detail().pauses.map(pause => ({...pause})), [{start_ms: 8_333 / 16, end_ms: null}]);
  const files = readdirSync(join(store.directory, "audio"));
  assert.ok(files.every(file => file.endsWith(".wav")));
  assert.equal(readFileSync(join(store.directory, "audio", files[0])).length, 44 + 8_333 * 2);
  assert.deepEqual(store.readRange(first, 0, 8_333), Buffer.concat([pcm(), pcm(333)]));
  wall += 30_000;
  const second = store.start();
  assert.notEqual(second, first);
  assert.equal(store.db.prepare("SELECT start_ms FROM streams WHERE id=?").get(second)!.start_ms, 30_000);
  assert.deepEqual(store.detail().pauses.map(pause => ({...pause})), [{start_ms: 8_333 / 16, end_ms: 30_000}]);
  store.append(second, pcm());
  store.stop(second);
  assert.equal(store.meeting.total_samples, 16_333, "paused wall time must not become invented PCM");
  assert.deepEqual(store.detail().gaps, []);
});

test("a paused meeting survives closing and reopening without a recording-loss gap", t => {
  const f = fixture(t);
  const first = f.store.start();
  f.store.append(first, pcm());
  f.store.pause(first);
  f.close(f.store);
  const restored = f.open();
  assert.equal(restored.meeting.capture_state, "paused");
  assert.equal(restored.detail().gaps.length, 0);
  assert.equal(restored.detail().pauses.length, 1);
  assert.deepEqual(restored.readRange(first, 0, 8_000), pcm());
  const resumed = restored.start();
  restored.append(resumed, pcm(111));
  restored.stop(resumed);
  assert.equal(restored.meeting.total_samples, 8_111);
  assert.notEqual(restored.detail().pauses[0].end_ms, null);
});

test("finishing a pause permits ordinary finalization without loss acknowledgement", t => {
  const {store} = fixture(t);
  const sid = store.start();
  store.append(sid, pcm());
  store.pause(sid);
  recognizeAll(store);
  assert.throws(() => store.requestSummary(true), /종료/);
  store.finish();
  store.finish();
  assert.equal(store.meeting.capture_state, "stopped");
  assert.notEqual(store.meeting.ended_at, null);
  assert.notEqual(store.detail().pauses[0].end_ms, null);
  store.requestSummary(true);
  const task = store.prepareSummary()!;
  assert.ok(task);
  assert.equal(store.acceptSummary(task, {changes: [], model_info: {engine: "none", model: "none", revision: "none"}}), true);
  store.approve(store.meeting.summary_revision);
  assert.equal(store.detail().snapshots[0].partial, false);
  assert.equal(store.meeting.minutes_state, "approved");
  assert.doesNotMatch(store.markdown("minutes"), /누락되었습니다/);
});

test("late frames and old stop/pause requests cannot change a resumed stream", t => {
  const {store} = fixture(t);
  const first = store.start();
  store.append(first, pcm());
  store.pause(first);
  store.pause(first);
  const current = store.start();
  assert.throws(() => store.append(first, pcm()), /활성 녹음/);
  store.pause(first);
  store.stop(first, "late device error");
  assert.equal(store.meeting.capture_state, "recording");
  assert.throws(() => store.start(), /이미 녹음/);
  assert.throws(() => store.finish(), /일시중지/);
  store.append(current, pcm(19));
  store.stop(current);
  assert.equal(store.meeting.total_samples, 8_019);
  assert.equal(store.detail().pauses.length, 1);
  assert.equal(store.detail().gaps.length, 0);
});

test("a real device interruption after resume retains its loss gap when the meeting is finished", t => {
  const {store} = fixture(t);
  const first = store.start();
  store.append(first, pcm());
  store.pause(first);
  const second = store.start();
  store.append(second, pcm());
  store.stop(second, "마이크 연결 끊김");
  store.finish();
  recognizeAll(store);
  assert.equal(store.meeting.capture_state, "stopped");
  assert.equal(store.detail().pauses.length, 1);
  assert.equal(store.detail().gaps.length, 1);
  assert.throws(() => store.requestSummary(true), /누락/);
});

test("paused bundles retain resume state and audio through export/import", async t => {
  const f = fixture(t);
  const sid = f.store.start();
  f.store.append(sid, pcm());
  f.store.pause(sid);
  const archive = join(f.root, "paused.meetive");
  await exportBundle(f.store, archive);
  const path = await importBundle(archive, join(f.root, "restored"), new Set());
  const restored = f.open(path);
  assert.equal(restored.meeting.capture_state, "paused");
  assert.deepEqual(restored.detail().pauses, f.store.detail().pauses);
  assert.deepEqual(restored.readRange(sid, 0, 8_000), pcm());
  restored.finish();
  assert.equal(restored.detail().gaps.length, 0);
});

test("legacy v1 bundles without a pause table migrate on opening", async t => {
  const f = fixture(t);
  const sid = f.store.start();
  f.store.append(sid, pcm());
  f.store.stop(sid);
  f.store.db.exec("DROP TABLE pauses");
  const archive = join(f.root, "legacy.meetive");
  await exportBundle(f.store, archive);
  const path = await importBundle(archive, join(f.root, "restored"), new Set());
  const restored = f.open(path);
  assert.deepEqual(restored.detail().pauses, []);
  assert.equal(restored.meeting.capture_state, "stopped");
  const current = restored.start();
  restored.pause(current);
  assert.equal(restored.meeting.capture_state, "paused");
});
