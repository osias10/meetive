import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MeetingStore, UnreadableAudioError } from "../src/core/store.ts";
import { normalizeWhisperJson } from "../src/inference/local.ts";
import { exportBundle, importBundle } from "../src/core/bundle.ts";
import type { SttResult, SummaryResult } from "../src/shared/contracts.ts";

const fixtures: { root: string; store: MeetingStore }[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "meetive-test-"));
  const store = new MeetingStore(join(root, "meeting"), {
    title: "회고",
    stt_mode: "local",
    auto_summary: true,
    glossary: [],
  });
  fixtures.push({ root, store });
  return { root, store };
}
function capture(store: MeetingStore, seconds = 2) {
  const sid = store.start();
  for (let i = 0; i < seconds * 2; i++) {
    const pcm = Buffer.alloc(16000);
    for (let j = 0; j < 8000; j++)
      pcm.writeInt16LE(Math.round(2000 * Math.sin(j * 0.2)), j * 2);
    store.append(sid, pcm);
  }
  store.stop(sid);
  return sid;
}
function recognize(
  store: MeetingStore,
  text = "금요일까지 보고서를 작성합니다.",
) {
  const task = store.claimUnit()!;
  assert.ok(task);
  const result: SttResult = {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [
      {
        start_sample: task.request.owned_start_sample,
        end_sample: task.request.owned_end_sample,
        text,
        timing_precision_ms: 100,
      },
    ],
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  assert.equal(store.acceptStt(task.request, result), true);
  return { task, result };
}
function summary(store: MeetingStore, final = false) {
  store.requestSummary(final);
  const task = store.prepareSummary()!;
  assert.ok(task);
  const first = task.request.segments[0];
  const result: SummaryResult = {
    changes: first
      ? [
          {
            op: "add",
            kind: "action",
            state: "proposed",
            title: "보고서 작성",
            detail: "금요일까지 작성",
            assignee_text: null,
            due_text: "금요일",
            due_at: null,
            evidence: [{ segment_id: first.id, revision: first.revision }],
          },
        ]
      : [],
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  return { task, result };
}

test("durable WAV, exactly-once final result and evidence playback", () => {
  const { store } = setup();
  capture(store);
  const { task, result } = recognize(store);
  assert.equal(store.acceptStt(task.request, result), false);
  assert.equal(store.detail().segments.length, 1);
  assert.equal(store.meeting.pending_units, 0);
  const clip = store.audioClip(store.detail().segments[0].id);
  assert.equal(clip.toString("ascii", 0, 4), "RIFF");
  assert.equal(clip.length, 44 + 64000);
  assert.ok(
    readdirSync(join(store.directory, "audio")).some((x) => x.endsWith(".wav")),
  );
});
test("old generation cannot commit after restart", () => {
  const { root, store } = setup();
  capture(store);
  const task = store.claimUnit()!;
  store.close();
  const reopened = new MeetingStore(join(root, "meeting"));
  reopened.recover();
  const stale: SttResult = {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [],
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  assert.equal(reopened.acceptStt(task.request, stale), false);
  assert.ok(reopened.claimUnit());
  reopened.close();
});
test("source edit during summary rejects stale response", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store);
  const segment = store.detail().segments[0];
  store.editSegment(segment.id, 1, "금요일에는 작성하지 않습니다.");
  assert.equal(store.acceptSummary(task, result), false);
  assert.equal(store.items().length, 0);
  assert.equal(store.work.processed_seq, 0);
});
test("append while summary running accepts snapshot and leaves later work", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store);
  capture(store);
  recognize(store, "담당자는 미정입니다.");
  assert.equal(store.acceptSummary(task, result), true);
  assert.ok(store.work.desired_seq > store.work.processed_seq);
});
test("retry with new pending changes uses one work row without unique collision", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task } = summary(store);
  capture(store);
  recognize(store, "일정을 다시 확인합니다.");
  store.failSummary(task, "서버 연결 실패");
  assert.equal(store.work.state, "idle");
  assert.equal(store.work.attempts, 1);
  assert.ok(store.work.desired_seq > task.through);
});
test("approval requires fresh final revision, old approved snapshot stays immutable", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store, true);
  assert.equal(store.acceptSummary(task, result), true);
  store.approve(store.meeting.summary_revision);
  const approved = store.detail().snapshots[0];
  assert.ok(approved.approved_at);
  const segment = store.detail().segments[0];
  store.editSegment(
    segment.id,
    segment.revision,
    "기한을 다음 주로 변경합니다.",
  );
  assert.throws(() => store.approve(store.meeting.summary_revision));
  assert.equal(
    store.detail().snapshots.find((s) => s.id === approved.id)!.approved_at,
    approved.approved_at,
  );
  assert.equal(store.meeting.minutes_state, "draft");
});
test("unrecognized audio prevents normal finalization, partial is explicit", () => {
  const { store } = setup();
  capture(store);
  assert.throws(() => store.requestSummary(true, false));
  store.requestSummary(true, true);
  const task = store.prepareSummary()!;
  store.acceptSummary(task, {
    changes: [],
    model_info: { engine: "none", model: "none", revision: "none" },
  });
  assert.throws(() => store.approve(store.meeting.summary_revision));
  store.approve(store.meeting.summary_revision, true);
  assert.match(store.markdown("minutes"), /누락/);
});
test("bad evidence rolls back entire result and cursor", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store);
  result.changes[0].evidence[0].segment_id = "not-in-request";
  assert.throws(() => store.acceptSummary(task, result));
  assert.equal(store.items().length, 0);
  assert.equal(store.work.processed_seq, 0);
});
test("archive remains after completion and bundle restore includes evidence", async () => {
  const { root, store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store, true);
  store.acceptSummary(task, result);
  store.approve(store.meeting.summary_revision);
  const destination = join(root, "archive.meetive");
  await exportBundle(store, destination);
  assert.ok(existsSync(destination));
  const imported = await importBundle(
    destination,
    join(root, "imported"),
    new Set(),
  );
  const restored = new MeetingStore(imported);
  assert.equal(restored.meeting.minutes_state, "approved");
  assert.equal(
    restored.audioClip(restored.detail().segments[0].id).length,
    64044,
  );
  assert.ok(readdirSync(join(store.directory, "audio")).length);
  await assert.rejects(() =>
    importBundle(
      destination,
      join(root, "duplicate"),
      new Set([store.meeting.id]),
    ),
  );
  restored.close();
});

test("manual refresh runs while automatic summaries are disabled and clears its request after completion", () => {
  const { store } = setup();
  store.setMeta("meeting", {
    ...store.getMeta<any>("meeting"),
    auto_summary: false,
  });
  capture(store);
  recognize(store);
  assert.equal(store.prepareSummary(), null);
  const { task, result } = summary(store);
  assert.equal(store.work.manual_requested, 1);
  assert.equal(store.acceptSummary(task, result), true);
  assert.equal(store.work.manual_requested, 0);
  capture(store);
  recognize(store, "다음 회의는 월요일입니다.");
  assert.equal(store.prepareSummary(), null);
});

test("a new explicit summary request fences an earlier final response", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store, true);
  store.requestSummary(false);
  assert.equal(store.acceptSummary(task, result), false);
  assert.equal(store.detail().snapshots.length, 0);
  assert.ok(store.prepareSummary());
});

test("physical recording gaps require explicit finalization and approval acknowledgement", () => {
  const { store } = setup();
  const sid = store.start();
  store.append(sid, Buffer.alloc(16000));
  store.stop(sid, "마이크가 분리되었습니다.");
  recognize(store);
  assert.equal(store.meeting.pending_units, 0);
  assert.throws(() => store.requestSummary(true), /누락/);
  store.requestSummary(true, true);
  const task = store.prepareSummary()!;
  assert.ok(task);
  store.acceptSummary(task, {
    changes: [],
    model_info: { engine: "test", model: "test", revision: "test" },
  });
  assert.equal(store.detail().snapshots[0].partial, true);
  assert.throws(() => store.approve(store.meeting.summary_revision), /누락/);
  store.approve(store.meeting.summary_revision, true);
});

test("resuming capture invalidates an in-flight finalization even before new STT exists", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const { task, result } = summary(store, true);
  const sid = store.start();
  assert.equal(store.acceptSummary(task, result), false);
  assert.notEqual(store.meeting.minutes_state, "review_ready");
  store.stop(sid);
});

test("forced units retain boundary review and cannot import context-owned samples", () => {
  const { store } = setup();
  capture(store, 21);
  const task = store.claimUnit()!;
  assert.ok(task);
  const segments = [
    {
      start_sample: task.request.owned_start_sample,
      end_sample: task.request.owned_end_sample,
      text: "강제 분할된 문장",
      timing_precision_ms: 10,
    },
  ];
  const result: SttResult = {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments,
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  assert.throws(
    () =>
      store.acceptStt(task.request, {
        ...result,
        segments: [
          { ...segments[0], end_sample: task.request.owned_end_sample + 1 },
        ],
      }),
    /시간 범위/,
  );
  assert.equal(store.acceptStt(task.request, result), true);
  assert.equal(store.detail().segments[0].needs_review, true);
});

test("finalization visits canonical segments once even when an early segment has later edits", () => {
  const { store } = setup();
  capture(store);
  recognize(store, "첫 번째 발언");
  capture(store);
  recognize(store, "두 번째 발언");
  const original = store.detail().segments[0];
  store.editSegment(original.id, 1, "첫 번째 발언 수정");
  store.editSegment(original.id, 2, "첫 번째 발언 최종 수정");
  store.db.prepare("UPDATE work SET batch_limit=1 WHERE id=1").run();
  store.requestSummary(true);
  const first = store.prepareSummary()!;
  assert.equal(first.last, false);
  assert.equal(first.through, 1);
  store.acceptSummary(first, {
    changes: [],
    model_info: { engine: "test", model: "test", revision: "test" },
  });
  const second = store.prepareSummary()!;
  assert.equal(second.last, true);
  assert.equal(second.through, 2);
  store.acceptSummary(second, {
    changes: [],
    model_info: { engine: "test", model: "test", revision: "test" },
  });
  assert.equal(store.work.processed_seq, store.work.desired_seq);
  assert.equal(store.work.desired_seq, 4);
  assert.equal(store.meeting.minutes_state, "review_ready");
  assert.equal(store.prepareSummary(), null);
});

test("summary date is a Seoul calendar date rather than an ISO timestamp", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  store.setMeta("meeting", {
    ...store.getMeta<any>("meeting"),
    started_at: "2026-10-10T16:00:00Z",
  });
  const { task } = summary(store);
  assert.equal(task.request.meeting_date, "2026-10-11");
});

test("long unrelated summary history is not copied into every new live request", () => {
  const { store } = setup();
  capture(store);
  recognize(store, "이전 계획 검토");
  const { task, result } = summary(store);
  store.acceptSummary(task, result);
  const first = store.detail().segments[0];
  store.db
    .prepare("UPDATE streams SET start_ms=0 WHERE id=?")
    .run(first.stream_id);
  capture(store);
  recognize(store, "배포 장애를 조사합니다.");
  const latest = store
    .detail()
    .segments.find((segment) => segment.id !== first.id)!;
  store.db
    .prepare("UPDATE streams SET start_ms=180000 WHERE id=?")
    .run(latest.stream_id);
  const next = store.prepareSummary()!;
  assert.ok(next);
  assert.equal(next.request.items.length, 0);
  assert.equal(
    next.request.segments.some((segment) => segment.id === first.id),
    false,
  );
});

test("corrected source sends historical item evidence separately and only commits current evidence", () => {
  const { store } = setup();
  capture(store);
  recognize(store, "금요일까지 보고서를 작성합니다.");
  const initial = summary(store);
  store.acceptSummary(initial.task, initial.result);
  const source = store.detail().segments[0];
  store.editSegment(source.id, 1, "보고서 작성 기한은 정하지 않았습니다.");
  const task = store.prepareSummary()!;
  assert.ok(task);
  assert.equal(
    task.request.segments.find((segment) => segment.id === source.id)!.revision,
    2,
  );
  assert.equal(
    task.request.prior_segments?.find((segment) => segment.id === source.id)!
      .revision,
    1,
  );
  assert.equal(
    task.request.prior_segments?.[0].text,
    "금요일까지 보고서를 작성합니다.",
  );
  const change = {
    ...initial.result.changes[0],
    op: "update" as const,
    item_id: store.items()[0].id,
    due_text: null,
    evidence: [{ segment_id: source.id, revision: 1 }],
  };
  assert.throws(
    () => store.acceptSummary(task, { ...initial.result, changes: [change] }),
    /근거/,
  );
  change.evidence[0].revision = 2;
  assert.equal(
    store.acceptSummary(task, { ...initial.result, changes: [change] }),
    true,
  );
  assert.equal(store.items()[0].needs_review, false);
  assert.equal(store.items()[0].evidence[0].revision, 2);
});

/** A meeting whose recognized speech consists of `count` utterances. */
function utterances(store: MeetingStore, count: number) {
  capture(store, 10);
  const task = store.claimUnit()!;
  const length = Math.floor(160_000 / count);
  assert.equal(store.acceptStt(task.request, {
    type: "result", job_id: task.request.job_id, attempt_generation: task.request.attempt_generation,
    segments: Array.from({ length: count }, (_, i) => ({
      start_sample: i * length, end_sample: (i + 1) * length, text: `발언 ${i}`, timing_precision_ms: 20,
    })),
    model_info: { engine: "test", model: "test", revision: "test" },
  }), true);
}
const nothingNew: SummaryResult = { changes: [], model_info: { engine: "test", model: "test", revision: "test" } };

test("a request that is too large shrinks to half of what was sent, down to one utterance, without using retries", () => {
  const { store } = setup();
  utterances(store, 25);
  store.requestSummary(false);
  for (const [size, limit] of [[25, 12], [12, 6], [6, 3], [3, 1]]) {
    const task = store.prepareSummary()!;
    assert.equal(task.size, size, "no request repeats the previous one");
    store.failSummary(task, "나누는 중", "멈춤");
    assert.equal(store.work.state, "idle");
    assert.equal(store.work.batch_limit, limit);
    assert.equal(store.work.attempts, 0);
    assert.equal(store.work.processed_seq, 0);
    assert.equal(store.meeting.error, "나누는 중");
  }
  const task = store.prepareSummary()!;
  assert.equal(task.size, 1);
  store.failSummary(task, "나누는 중", "멈춤");
  assert.equal(store.work.state, "failed");
  assert.equal(store.work.processed_seq, 0);
  assert.equal(store.meeting.error, "멈춤", "stopped work must not promise another attempt");
  assert.equal(store.prepareSummary(), null);

  store.retry();
  assert.equal(store.prepareSummary()!.size, 25, "a retry starts with a full batch again");
});

test("the batch grows again after full batches fit, up to the normal size", () => {
  const { store } = setup();
  utterances(store, 200);
  store.requestSummary(true);
  store.db.exec("UPDATE work SET batch_limit=1");
  const sizes: number[] = [];
  for (let task; (task = store.prepareSummary()); ) {
    sizes.push(task.size);
    assert.equal(store.acceptSummary(task, nothingNew), true);
  }
  assert.deepEqual(sizes, [1, 2, 3, 4, 6, 9, 13, 19, 28, 42, 60, 13]);
  assert.equal(store.meeting.minutes_state, "review_ready");
  assert.equal(store.work.batch_limit, 60, "never above the normal size");
});

test("a size that keeps failing is tried less and less often, and forgotten once a larger one fits", () => {
  /** Requests and too large ones for `count` utterances when `fits` decides per batch. */
  const run = (count: number, fits: (task: { size: number }, done: number) => boolean) => {
    const { store } = setup();
    utterances(store, count);
    store.requestSummary(true);
    const sizes: number[] = [];
    let failed = 0;
    for (let task; (task = store.prepareSummary()); ) {
      if (fits(task, store.work.final_cursor)) {
        sizes.push(task.size);
        store.acceptSummary(task, nothingNew);
      } else {
        failed++;
        store.failSummary(task, "나누는 중", "멈춤");
      }
    }
    assert.equal(sizes.reduce((sum, size) => sum + size, 0), count, "every utterance exactly once");
    assert.equal(store.meeting.minutes_state, "review_ready");
    return { sizes, failed };
  };
  for (const capacity of [1, 3, 7, 20]) {
    const { sizes, failed } = run(400, ({ size }) => size <= capacity);
    const needed = Math.ceil(400 / capacity);
    assert.ok(sizes.length <= needed * 1.35 + 4, `capacity ${capacity}: ${sizes.length} of ${needed}`);
    assert.ok(failed <= 10 + sizes.length / 16, `capacity ${capacity}: ${failed} too large`);
  }
  // One dense passage must not slow down the rest of a long meeting.
  const { sizes } = run(400, ({ size }, done) => size <= (done < 60 ? 2 : 60));
  assert.equal(Math.max(...sizes), 60);
  assert.ok(sizes.length < 60, `${sizes.length} requests`);
});

test("a batch that was not full says nothing about a larger one", () => {
  const { store } = setup();
  utterances(store, 5);
  store.requestSummary(false);
  store.db.exec("UPDATE work SET batch_limit=6");
  assert.equal(store.acceptSummary(store.prepareSummary()!, nothingNew), true);
  assert.equal(store.work.batch_limit, 6);
});

test("a crossing model utterance remains archived after ownership trimming and user edits", () => {
  const { store } = setup();
  capture(store, 22);
  const task = store.claimUnit()!;
  assert.equal(task.request.owned_end_sample, 320000);
  const result = normalizeWhisperJson(
    {
      transcription: [
        {
          text: " 소유 문장 다음 문맥",
          offsets: { from: 19000, to: 21000 },
          tokens: [
            { text: " 소유 문장", offsets: { from: 19000, to: 20000 } },
            { text: " 다음 문맥", offsets: { from: 20000, to: 21000 } },
          ],
        },
      ],
    },
    task.request,
  );
  assert.equal(store.acceptStt(task.request, result), true);
  const segment = store.detail().segments[0];
  assert.equal(segment.text, "소유 문장");
  assert.equal(segment.needs_review, true);
  store.editSegment(segment.id, segment.revision, "사용자가 수정한 문장");
  const archived = JSON.parse(
    (
      store.db
        .prepare("SELECT result_json FROM units WHERE id=?")
        .get(task.request.job_id) as { result_json: string }
    ).result_json,
  ) as SttResult;
  assert.equal(archived.raw_segments![0].text, " 소유 문장 다음 문맥");
  assert.equal(archived.raw_segments![0].end_sample, 336000);
  assert.equal(archived.segments[0].text, "소유 문장");
  assert.deepEqual(archived.model_info, result.model_info);
});

test("legacy units migrate and preserve a silent result with model metadata across restart", () => {
  const { root, store } = setup();
  capture(store);
  store.db.exec("ALTER TABLE units DROP COLUMN result_json");
  store.close();
  const reopened = new MeetingStore(join(root, "meeting"));
  const task = reopened.claimUnit()!;
  const result: SttResult = {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [],
    raw_segments: [],
    model_info: {
      engine: "silence-fixture",
      model: "test",
      revision: "pinned-revision",
    },
  };
  assert.equal(reopened.acceptStt(task.request, result), true);
  assert.equal(reopened.detail().segments.length, 0);
  assert.equal(reopened.meeting.pending_units, 0);
  reopened.close();
  const restored = new MeetingStore(join(root, "meeting"));
  try {
    assert.deepEqual(
      JSON.parse(
        (
          restored.db
            .prepare("SELECT result_json FROM units WHERE id=?")
            .get(task.request.job_id) as { result_json: string }
        ).result_json,
      ),
      result,
    );
  } finally {
    restored.close();
  }
});

test("meeting detail bounds snapshot transfer while retaining older approvals in SQLite", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const initial = summary(store, true);
  assert.equal(store.acceptSummary(initial.task, initial.result), true);
  store.approve(store.meeting.summary_revision);
  const approved = store.detail().snapshots[0];
  for (let index = 0; index < 6; index++) {
    const next = summary(store);
    assert.equal(store.acceptSummary(next.task, next.result), true);
  }
  assert.equal(store.detail().snapshots.length, 5);
  assert.equal(
    store.detail().snapshots.some((snapshot) => snapshot.id === approved.id),
    false,
  );
  assert.equal(
    (
      store.db
        .prepare("SELECT approved_at FROM snapshots WHERE id=?")
        .get(approved.id) as { approved_at: string }
    ).approved_at,
    approved.approved_at,
  );
  assert.equal(
    (
      store.db.prepare("SELECT count(*) count FROM snapshots").get() as {
        count: number;
      }
    ).count,
    7,
  );
});

test.after(() => {
  for (const { root, store } of fixtures) {
    try {
      store.close();
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

const audioFile = (store: MeetingStore, stream: string) =>
  join(
    store.directory,
    String(
      store.db.prepare("SELECT path FROM chunks WHERE stream_id=?").get(stream)!
        .path,
    ),
  );
const retryNow = (store: MeetingStore) =>
  store.db.prepare("UPDATE units SET available_at=0").run();

test("damaged audio costs only the units inside it", () => {
  const { root, store } = setup();
  const file = audioFile(store, capture(store, 22));
  const copy = join(root, "copy.wav");
  copyFileSync(file, copy);
  // Units are 0-20 s and 20-22 s. Half a second of the first unit's context survives.
  truncateSync(file, 44 + 20.5 * 32_000);
  const { task } = recognize(store);
  assert.equal(task.request.input_start_sample, 0);
  assert.equal(task.request.sample_count, 320_000);
  assert.equal(task.pcm.length, 640_000);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.throws(() => store.claimUnit(), UnreadableAudioError);
    assert.equal(store.claimUnit(), null, "the next claim must move on");
    retryNow(store);
  }
  assert.equal(store.claimUnit(), null, "a lost unit is not retried forever");
  assert.equal(store.meeting.transcription_state, "error");
  assert.match(store.meeting.error!, /0:20~0:22 구간/);
  copyFileSync(copy, file);
  store.retry();
  recognize(store);
  assert.equal(store.meeting.error, null);
  assert.equal(store.meeting.transcription_state, "complete");
});

test("a later success does not hide an unreadable recording", () => {
  const { store } = setup();
  truncateSync(audioFile(store, capture(store)), 44);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.throws(() => store.claimUnit(), UnreadableAudioError);
    retryNow(store);
  }
  const lost = store.meeting.error!;
  assert.match(lost, /녹음 파일을 읽지 못해/);
  capture(store);
  recognize(store);
  assert.equal(store.meeting.error, lost);

  // The lost unit may stay forever, so newer problems have to remain visible too.
  store.requestSummary(true, true);
  const task = store.prepareSummary()!;
  store.failSummary(task, "요약 서버 인증 실패");
  assert.equal(store.meeting.error, `${lost} 요약 서버 인증 실패`);
  store.stop(store.start(), "마이크 연결이 끊겼습니다.");
  assert.equal(store.meeting.error, `${lost} 마이크 연결이 끊겼습니다.`);
  capture(store);
  store.failUnit(store.claimUnit()!.request, "인식 서버에 연결할 수 없습니다.");
  assert.equal(store.meeting.error, `${lost} 인식 서버에 연결할 수 없습니다.`);
});

test("lost audio does not replace an error that needs action", () => {
  const { store } = setup();
  capture(store);
  truncateSync(audioFile(store, capture(store)), 44);
  const auth = "인식 서버 인증에 실패했습니다. API 키를 확인하세요.";
  for (let attempt = 0; attempt < 3; attempt++) {
    store.failUnit(store.claimUnit()!.request, auth);
    // The damaged unit is always reached after the readable one.
    assert.throws(() => store.claimUnit(), UnreadableAudioError);
    assert.match(store.meeting.error!, /^녹음 파일을 읽지 못해/);
    assert.ok(store.meeting.error!.endsWith(auth));
    retryNow(store);
  }
  assert.equal(store.claimUnit(), null);
  assert.ok(store.meeting.error!.endsWith(auth));
});

test("unreadable units are failed together on the way to readable speech", () => {
  const { store } = setup();
  const damaged = capture(store);
  const insert = store.db.prepare(
    "INSERT INTO units(id,stream_id,start_sample,end_sample) VALUES(?,?,?,?)",
  );
  for (let i = 0; i < 40; i++) insert.run(`lost-${i}`, damaged, i, i + 1);
  truncateSync(audioFile(store, damaged), 44);
  const live = capture(store);
  const { task } = recognize(store);
  assert.equal(task.request.stream_id, live);
  for (let attempt = 0; attempt < 2; attempt++) {
    retryNow(store);
    assert.throws(() => store.claimUnit(), UnreadableAudioError);
  }
  assert.equal(store.hasClaimableUnit, false);
  assert.match(store.meeting.error!, /읽지 못한 구간은 모두 41개입니다/);
});

test("recovery clears the notice of a unit it removes", () => {
  const { store } = setup();
  const stream = capture(store);
  recognize(store);
  // As left by an older version: the next unit starts past the recovered end.
  store.db
    .prepare(
      "INSERT INTO units(id,stream_id,start_sample,end_sample) VALUES('past',?,32000,48000)",
    )
    .run(stream);
  const past = store.db.prepare("SELECT * FROM units WHERE id='past'").get()!;
  store.db.prepare("UPDATE units SET state='running' WHERE id='past'").run();
  store.failUnit(
    { job_id: "past", attempt_generation: past.generation } as never,
    "INVALID_STT_REQUEST",
  );
  assert.equal(store.meeting.error, "INVALID_STT_REQUEST");
  store.recover();
  assert.equal(store.meeting.error, null);
  assert.equal(store.meeting.transcription_state, "complete");
});

test("recovery drops queued units whose audio was lost in the crash", () => {
  const { store } = setup();
  const stream = store.start();
  for (let i = 0; i < 24; i++) {
    const pcm = Buffer.alloc(16_000);
    if (i % 6 < 4)
      for (let j = 0; j < 8_000; j++)
        pcm.writeInt16LE(Math.round(6_000 * Math.sin(j / 9)), j * 2);
    store.append(stream, pcm);
  }
  const file = audioFile(store, stream);
  for (const writer of (
    store as unknown as { writers: Map<string, { fd: number }> }
  ).writers.values())
    closeSync(writer.fd);
  store.db.close();
  // Three seconds reached the disk; the rest of the file reads back as zeros.
  const bytes = readFileSync(file);
  writeFileSync(file, bytes.fill(0, 44 + 3 * 32_000));
  const recovered = new MeetingStore(store.directory);
  fixtures.at(-1)!.store = recovered;
  recovered.recover();
  assert.equal(recovered.meeting.total_samples, 48_000);
  let cursor = 0;
  for (const unit of recovered.db
    .prepare("SELECT start_sample,end_sample FROM units ORDER BY start_sample")
    .all()) {
    assert.equal(unit.start_sample, cursor);
    cursor = Number(unit.end_sample);
  }
  assert.equal(cursor, 48_000);
  while (recovered.meeting.pending_units) recognize(recovered);
  assert.equal(recovered.meeting.transcription_state, "complete");
});

const noChanges: SummaryResult = {
  changes: [],
  model_info: { engine: "test", model: "test", revision: "test" },
};
/** An attached recording cut into several parts of twenty seconds at most. */
function attachParts(store: MeetingStore, parts = 3) {
  const block = Buffer.alloc(20 * 32_000);
  for (let i = 0; i < block.length / 2; i++)
    block.writeInt16LE(Math.round(3000 * Math.sin(i * 0.2)), i * 2);
  const sid = store.startImport();
  for (let i = 0; i < parts; i++) store.appendImport(sid, block);
  store.finishImport(sid);
}

test("cancelled speech stays stopped with its text until the user continues", () => {
  const { store, root } = setup();
  attachParts(store);
  const parts = store.meeting.pending_units;
  assert.ok(parts >= 3);
  recognize(store, "첫 발언");
  const running = store.claimUnit()!;
  assert.equal(store.cancelProcessing(), true);
  assert.equal(store.cancelProcessing(), false, "nothing is left to stop");

  const stopped = (s: MeetingStore) => {
    const { meeting, segments } = s.detail();
    assert.equal(meeting.speech_cancelled, true);
    assert.equal(meeting.minutes_cancelled, true, "the first part must not be summarized either");
    assert.equal(meeting.pending_units, parts - 1);
    assert.equal(meeting.transcription_state, "waiting", "neither delayed nor complete");
    assert.equal(meeting.error, null);
    assert.deepEqual(segments.map((segment) => segment.text), ["첫 발언"]);
    assert.equal(s.speechBacklog.remaining, 0);
    assert.equal(s.minutesBacklog, null);
    assert.equal(s.claimUnit(), null);
    assert.equal(s.prepareSummary(), null);
  };
  stopped(store);
  // An answer that was already on its way, as a result or as an error.
  assert.equal(store.acceptStt(running.request, {
    type: "result", job_id: running.request.job_id,
    attempt_generation: running.request.attempt_generation, segments: [],
    model_info: { engine: "test", model: "test", revision: "test" },
  }), false);
  store.failUnit(running.request, "늦은 오류");
  // Neither corrected settings nor a changed model continue what the user stopped.
  store.retryTranscription();
  store.retry();
  assert.equal(store.retrySummary(), false);
  stopped(store);
  store.close();
  const reopened = new MeetingStore(join(root, "meeting"));
  fixtures.at(-1)!.store = reopened;
  reopened.recover();
  stopped(reopened);

  reopened.resumeProcessing();
  assert.equal(reopened.meeting.speech_cancelled, false);
  assert.equal(reopened.meeting.minutes_cancelled, false);
  for (let i = 1; i < parts; i++) recognize(reopened, `발언 ${i}`);
  assert.equal(reopened.meeting.pending_units, 0);
  assert.equal(reopened.detail().segments.length, parts);
  assert.equal(reopened.acceptSummary(reopened.prepareSummary()!, noChanges), true);
});

test("cancelled minutes ignore a late answer and go on from the same place", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  const late = store.prepareSummary()!;
  assert.equal(store.cancelProcessing(), true);
  assert.equal(store.meeting.speech_cancelled, false);
  assert.equal(store.meeting.minutes_cancelled, true);
  assert.equal(store.meeting.summary_state, "stale");
  assert.equal(store.acceptSummary(late, noChanges), false);
  store.failSummary(late, "늦은 오류");
  assert.equal(store.meeting.error, null);
  const [segment] = store.detail().segments;
  store.editSegment(segment!.id, segment!.revision, "고친 발언");
  assert.equal(store.prepareSummary(), null, "a correction does not restart them");
  store.resumeProcessing();
  const task = store.prepareSummary()!;
  assert.equal(task.request.segments[0]!.text, "고친 발언");
  assert.equal(store.acceptSummary(task, noChanges), true);
  assert.equal(store.meeting.minutes_cancelled, false);
  assert.equal(store.cancelProcessing(), false, "finished work cannot be cancelled");
});

test("cancelled final minutes are completed when the user continues", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  assert.equal(store.acceptSummary(store.prepareSummary()!, noChanges), true);
  store.requestSummary(true);
  assert.ok(store.prepareSummary());
  assert.equal(store.cancelProcessing(), true);
  assert.equal(store.meeting.minutes_cancelled, true);
  store.resumeProcessing();
  const task = store.prepareSummary()!;
  assert.equal(task.final, true);
  assert.equal(store.acceptSummary(task, noChanges), true);
  assert.equal(store.meeting.minutes_state, "review_ready");
});

test("minutes of the text so far can be requested while the rest stays cancelled", () => {
  const { store } = setup();
  attachParts(store);
  recognize(store, "첫 발언");
  store.cancelProcessing();
  store.requestSummary(false);
  assert.equal(store.acceptSummary(store.prepareSummary()!, noChanges), true);
  assert.equal(store.meeting.minutes_cancelled, false);
  assert.equal(store.meeting.speech_cancelled, true);
  assert.equal(store.claimUnit(), null);
  assert.throws(() => store.requestSummary(true), /누락된 구간/);
  store.requestSummary(true, true);
  assert.equal(store.acceptSummary(store.prepareSummary()!, noChanges), true);
  assert.equal(store.detail().snapshots[0]!.partial, true);
});

test("a new recording is processed although earlier speech was cancelled", () => {
  const { store } = setup();
  const pcm = Buffer.alloc(16_000);
  for (let j = 0; j < 8_000; j++) pcm.writeInt16LE(Math.round(2000 * Math.sin(j * 0.2)), j * 2);
  const first = store.start();
  for (let i = 0; i < 4; i++) store.append(first, pcm);
  store.pause(first);
  assert.equal(store.cancelProcessing(), true);
  const second = store.start();
  assert.equal(store.meeting.transcription_state, "processing");
  for (let i = 0; i < 4; i++) store.append(second, pcm);
  store.stop(second);
  const { task } = recognize(store, "새 발언");
  assert.equal(task.request.stream_id, second);
  assert.equal(store.claimUnit(), null);
  assert.equal(store.meeting.speech_cancelled, true);
  assert.ok(store.prepareSummary(), "the new speech is summarized");
});

test("cancelling clears the error of the stopped retry only", () => {
  const { store } = setup();
  attachParts(store);
  store.failUnit(store.claimUnit()!.request, "서버 연결 오류");
  assert.equal(store.meeting.error, "서버 연결 오류");
  store.cancelProcessing();
  assert.equal(store.meeting.error, null);
  store.resumeProcessing();
  // A part given up for good keeps its message and needs an explicit retry.
  store.db.exec("UPDATE units SET state='failed',attempts=3,error='인식 실패' WHERE id=(SELECT id FROM units ORDER BY start_sample LIMIT 1)");
  store.setMeta("meeting", { ...store.getMeta<object>("meeting"), error: "인식 실패" });
  store.db.exec("UPDATE units SET state='retry',error='인식 실패' WHERE id=(SELECT id FROM units ORDER BY start_sample LIMIT 1 OFFSET 1)");
  store.cancelProcessing();
  assert.equal(store.meeting.error, "인식 실패");
  assert.equal(store.meeting.transcription_state, "error");
});

test("a bundle with cancelled work can be restored and continued", async () => {
  const { store, root } = setup();
  attachParts(store);
  store.cancelProcessing();
  const file = join(root, "cancelled.meetive.zip");
  await exportBundle(store, file);
  const restored = new MeetingStore(await importBundle(file, join(root, "restored"), new Set()));
  try {
    restored.recover();
    assert.equal(restored.meeting.speech_cancelled, true);
    restored.resumeProcessing();
    assert.ok(restored.claimUnit());
  } finally {
    restored.close();
  }
});

test("work that had failed before the cancel does not restart by itself either", () => {
  const { store } = setup();
  attachParts(store);
  recognize(store, "첫 발언");
  for (let i = 0; i < 3; i++) {
    store.db.exec("UPDATE units SET available_at=0");
    store.failUnit(store.claimUnit()!.request, "인식 실패");
  }
  store.db.exec("UPDATE work SET state='failed',attempts=3,error='요약 실패'");
  assert.equal(store.cancelProcessing(), true);
  store.retryTranscription();
  assert.equal(store.retrySummary(), false);
  store.retry();
  assert.equal(store.claimUnit(), null);
  assert.equal(store.prepareSummary(), null);
  assert.equal(store.meeting.transcription_state, "error", "the failure stays visible");
  assert.equal(store.meeting.error, "요약 실패");
  store.resumeProcessing();
  store.retry();
  assert.ok(store.prepareSummary());
  store.failUnit(store.claimUnit()!.request, "일시 오류");
  assert.equal(store.meeting.transcription_state === "error", false, "all attempts are available again");
});

test("failed parts are not called cancelled when only the minutes were stopped", () => {
  const { store } = setup();
  attachParts(store);
  recognize(store, "첫 발언");
  store.db.exec("UPDATE units SET state='failed',attempts=3,error='인식 실패' WHERE state!='done'");
  assert.equal(store.cancelProcessing(), true);
  assert.equal(store.meeting.speech_cancelled, false);
  assert.equal(store.meeting.minutes_cancelled, true);
});
