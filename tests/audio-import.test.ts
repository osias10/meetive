import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { MeetingStore } from "../src/core/store.ts";
import { IMPORT_BLOCK_MAX_BYTES } from "../src/shared/contracts.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "meetive-import-"));
  const opened = new Set<MeetingStore>();
  const make = (name: string) => {
    const s = new MeetingStore(join(root, name), {
      title: "첨부 시험", stt_mode: "local", auto_summary: false, glossary: [],
    });
    opened.add(s);
    return s;
  };
  t.after(() => {
    for (const s of opened) s.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-import-"));
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  return {root, make, track: (s: MeetingStore) => opened.add(s)};
}
/** 3 s of tone then 1 s of silence, repeated, so the VAD planner cuts real units. */
function speech(seconds: number) {
  const samples = seconds * 16_000;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++)
    pcm.writeInt16LE(i % 64_000 < 48_000 ? Math.round(3000 * Math.sin(i * 0.2)) : 0, i * 2);
  return pcm;
}
function importAll(store: MeetingStore, pcm: Buffer) {
  const sid = store.startImport();
  for (let offset = 0; offset < pcm.length; offset += IMPORT_BLOCK_MAX_BYTES)
    store.appendImport(sid, pcm.subarray(offset, offset + IMPORT_BLOCK_MAX_BYTES));
  return sid;
}
function recognizeAll(store: MeetingStore) {
  let count = 0;
  for (let task = store.claimUnit(); task; task = store.claimUnit()) {
    count++;
    assert.equal(store.acceptStt(task.request, {
      type: "result", job_id: task.request.job_id, attempt_generation: task.request.attempt_generation,
      segments: [{start_sample: task.request.owned_start_sample, end_sample: task.request.owned_end_sample, text: "첨부 발언", timing_precision_ms: 20}],
      model_info: {engine: "test", model: "test", revision: "test"},
    }), true);
  }
  return count;
}
const layout = (s: MeetingStore) => ({
  units: s.db.prepare("SELECT start_sample,end_sample,forced FROM units ORDER BY start_sample").all().map(r => ({...r})),
  chunks: s.db.prepare("SELECT start_sample,samples,sealed FROM chunks ORDER BY start_sample").all().map(r => ({...r})),
  frames: s.db.prepare("SELECT start_sample,samples FROM frames ORDER BY seq").all().map(r => ({...r})),
});

test("an imported file yields the same chunks, frames and VAD units as live capture", t => {
  const f = fixture(t);
  const pcm = speech(75);
  const live = f.make("live");
  const sid = live.start();
  for (let offset = 0; offset < pcm.length; offset += 16_000) live.append(sid, pcm.subarray(offset, offset + 16_000));
  live.stop(sid);
  const imported = f.make("imported");
  const iid = importAll(imported, pcm);
  imported.finishImport(iid);
  const a = layout(live), b = layout(imported);
  assert.deepEqual(b, a);
  assert.ok(b.units.length > 5, "silence must split the audio into several units");
  assert.equal(b.chunks.length, 2, "75 s spans two 60 s WAV chunks");
  assert.ok(b.frames.every(frame => (frame.samples as number) <= 8_000));
  assert.ok(readdirSync(join(imported.directory, "audio")).every(name => name.endsWith(".wav")));
  assert.deepEqual(imported.readRange(iid, 0, 75 * 16_000), pcm);
  assert.equal(readFileSync(join(imported.directory, "audio", `${iid}-0.wav`)).length, 44 + 60 * 16_000 * 2);
});

test("a finished import is timed by audio length and reaches the final summary gate like a stopped recording", t => {
  const f = fixture(t);
  const store = f.make("fresh");
  const wall = Date.parse("2026-11-20T01:00:00Z");
  t.mock.method(Date, "now", () => wall);
  const sid = importAll(store, speech(75));
  assert.equal(store.meeting.capture_state, "ready", "nothing changes before the import is finished");
  assert.equal(store.meeting.started_at, null);
  assert.equal(store.claimUnit(), null, "units of an unfinished import are never transcribed");
  store.finishImport(sid);
  const m = store.meeting;
  assert.equal(m.capture_state, "stopped");
  assert.equal(m.total_samples, 75 * 16_000);
  assert.equal(m.started_at, new Date(wall - 75_000).toISOString());
  assert.equal(m.ended_at, new Date(wall).toISOString());
  assert.equal(store.db.prepare("SELECT start_ms FROM streams WHERE id=?").get(sid)!.start_ms, 0);
  assert.ok(recognizeAll(store) > 0);
  assert.equal(store.meeting.pending_units, 0);
  assert.equal(store.meeting.transcription_state, "complete");
  const detail = store.detail();
  assert.equal(detail.segments.at(-1)!.end_ms, 75_000);
  assert.deepEqual(detail.gaps, []);
  store.requestSummary(true);
  const task = store.prepareSummary();
  assert.ok(task);
  assert.equal(store.acceptSummary(task, {changes: [], model_info: {engine: "none", model: "none", revision: "none"}}), true);
  store.approve(store.meeting.summary_revision);
  assert.equal(store.meeting.minutes_state, "approved");
  assert.throws(() => store.startImport(), /완료된 회의/);
});

test("importing into a paused meeting continues the timeline without inventing wall-clock time", t => {
  const f = fixture(t);
  const store = f.make("paused");
  let wall = Date.parse("2026-11-20T01:00:00Z");
  t.mock.method(Date, "now", () => wall);
  const first = store.start();
  store.append(first, Buffer.alloc(16_000, 9));
  store.append(first, Buffer.alloc(16_000, 9));
  store.pause(first);
  wall += 600_000;
  const sid = importAll(store, speech(10));
  store.finishImport(sid);
  assert.equal(store.db.prepare("SELECT start_ms FROM streams WHERE id=?").get(sid)!.start_ms, 1_000);
  assert.deepEqual(store.detail().pauses.map(p => ({...p})), [{start_ms: 1_000, end_ms: 1_000}]);
  assert.deepEqual(store.detail().gaps, []);
  assert.equal(store.meeting.total_samples, 11 * 16_000);
  assert.equal(store.meeting.capture_state, "stopped");
});

test("cancelling an import removes its audio and rows and leaves the meeting untouched", t => {
  const f = fixture(t);
  const store = f.make("cancel");
  assert.throws(() => store.appendImport("missing", Buffer.alloc(2)), /첨부/);
  const sid = importAll(store, speech(70));
  assert.throws(() => store.start(), /첨부하는 중/);
  assert.throws(() => store.startImport(), /이미 오디오 파일/);
  assert.throws(() => store.appendImport(sid, Buffer.alloc(3)), /오디오 데이터/);
  assert.throws(() => store.appendImport(sid, Buffer.alloc(IMPORT_BLOCK_MAX_BYTES + 2)), /오디오 데이터/);
  assert.ok(store.meeting.total_samples > 0);
  store.abortImport(sid);
  for (const table of ["streams", "chunks", "frames", "units"])
    assert.equal(store.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 0, table);
  assert.deepEqual(readdirSync(join(store.directory, "audio")), []);
  assert.equal(store.meeting.capture_state, "ready");
  assert.equal(store.meeting.started_at, null);
  assert.throws(() => store.finishImport(sid), /첨부/);
  // The meeting remains usable for live recording afterwards.
  const live = store.start();
  store.append(live, Buffer.alloc(16_000));
  store.stop(live);
  assert.equal(store.meeting.total_samples, 8_000);
});

test("imports are refused while recording and an empty import cannot finish", t => {
  const f = fixture(t);
  const store = f.make("busy");
  const live = store.start();
  assert.throws(() => store.startImport(), /녹음 중/);
  store.pause(live);
  const sid = store.startImport();
  assert.throws(() => store.finishImport(sid), /찾지 못했습니다/);
  store.abortImport(sid);
  assert.equal(store.meeting.capture_state, "paused");
});

test("an import interrupted by a crash is discarded on recovery", t => {
  const f = fixture(t);
  const store = f.make("crash");
  const sid = importAll(store, speech(30));
  const reopened = new MeetingStore(store.directory);
  f.track(reopened);
  reopened.recover();
  assert.equal(reopened.db.prepare("SELECT count(*) n FROM streams").get()!.n, 0);
  assert.equal(reopened.meeting.capture_state, "ready");
  assert.deepEqual(reopened.detail().gaps, []);
  store.abortImport(sid);
  assert.deepEqual(readdirSync(join(store.directory, "audio")), []);
});

test("files joined in one session finish once and the 1 s gap makes the VAD cut between them", t => {
  const f = fixture(t);
  const tone = (seconds: number) => {
    const pcm = Buffer.alloc(seconds * 32_000);
    for (let i = 0; i < seconds * 16_000; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(i * 0.2)), i * 2);
    return pcm;
  };
  const withoutGap = f.make("no-gap");
  withoutGap.finishImport(importAll(withoutGap, Buffer.concat([tone(5), tone(5)])));
  assert.deepEqual(layout(withoutGap).units.map(u => u.end_sample), [160_000], "continuous speech alone spans both files");

  const store = f.make("joined");
  const sid = store.startImport();
  store.appendImport(sid, tone(5));
  store.appendImport(sid, Buffer.alloc(32_000)); // FILE_GAP_SAMPLES of silence
  store.appendImport(sid, tone(5));
  assert.equal(store.meeting.capture_state, "ready");
  store.finishImport(sid);
  assert.throws(() => store.finishImport(sid), /첨부/);
  const units = layout(store).units;
  assert.equal(units.length, 2);
  assert.ok((units[0].end_sample as number) > 80_000 && (units[0].end_sample as number) <= 96_000, "cut falls inside the gap");
  assert.equal(units[1].end_sample, 176_000);
  assert.equal(store.meeting.capture_state, "stopped");
  assert.equal(store.meeting.total_samples, 176_000);
  assert.equal(store.db.prepare("SELECT count(*) n FROM streams").get()!.n, 1);
});
