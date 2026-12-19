import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MeetingStore } from "../src/core/store.ts";
import { exportBundle, importBundle } from "../src/core/bundle.ts";
import {
  MINUTES_EDIT_LIMIT,
  buildMinutesHistory,
  diffMinutes,
  parseVersionItems,
} from "../src/shared/minutes-history.ts";
import { renderMinutesHtml } from "../src/shared/minutes-document.ts";
import type {
  SttResult,
  SummaryItem,
  SummaryResult,
} from "../src/shared/contracts.ts";

function item(patch: Partial<SummaryItem>): SummaryItem {
  return {
    id: "i",
    revision: 1,
    kind: "decision",
    state: "decided",
    title: "제목",
    detail: "내용",
    assignee_text: null,
    due_text: null,
    due_at: null,
    evidence: [],
    manual_locked: false,
    needs_review: false,
    invalidated: false,
    ...patch,
  };
}

test("diff detects added, removed, changed fields and ignores invalidated", () => {
  const before = [
    item({ id: "same" }),
    item({
      id: "edit",
      kind: "action",
      state: "proposed",
      assignee_text: null,
      due_text: "금요일",
    }),
    item({ id: "gone" }),
    item({ id: "excluded-later" }),
    item({ id: "was-hidden", invalidated: true }),
  ];
  const after = [
    item({ id: "same", revision: 5 }),
    item({
      id: "edit",
      kind: "action",
      state: "assigned",
      title: "새 제목",
      assignee_text: "김",
      due_text: "금요일 ",
    }),
    item({ id: "excluded-later", invalidated: true }),
    item({ id: "was-hidden" }),
    item({ id: "new" }),
  ];
  const diff = diffMinutes(before, after);
  assert.deepEqual(diff.added.map((i) => i.id).sort(), ["new", "was-hidden"]);
  assert.deepEqual(diff.removed.map((i) => i.id).sort(), [
    "excluded-later",
    "gone",
  ]);
  assert.deepEqual(
    diff.unchanged.map((i) => i.id),
    ["same"],
  );
  assert.equal(diff.changed.length, 1);
  // Whitespace-only and null/"" differences are not changes.
  assert.deepEqual(diff.changed[0].fields, ["title", "state", "assignee_text"]);
  assert.equal(diff.changed[0].before.state, "proposed");
  assert.equal(diff.changed[0].after.state, "assigned");
});

test("history listing orders, labels and bounds versions", () => {
  const snapshot = (
    id: string,
    revision: number,
    kind: string,
    approved_at: string | null = null,
  ) => ({
    id,
    revision,
    kind,
    created_at: `2026-12-03T0${revision}:00:00.000Z`,
    approved_at,
    partial: revision === 1,
    items: [
      item({ id: `${id}-a`, kind: "action" }),
      item({ id: `${id}-b` }),
      item({ id: `${id}-c`, invalidated: true }),
    ],
  });
  const entries = buildMinutesHistory(
    [
      snapshot("s1", 1, "live"),
      snapshot("s2", 2, "final", "2026-12-03T02:30:00.000Z"),
      snapshot("s4", 4, "final"),
    ],
    [
      {
        id: "e3",
        revision: 3,
        created_at: "2026-12-03T03:00:00.000Z",
        items: [item({})],
      },
    ],
    4,
  );
  assert.deepEqual(
    entries.map((e) => e.id),
    ["s4", "e3", "s2", "s1"],
  );
  assert.deepEqual(
    entries.map((e) => e.kind),
    ["final", "manual", "approved", "live"],
  );
  assert.equal(entries[0].current, true);
  assert.equal(entries.filter((e) => e.current).length, 1);
  assert.equal(entries[0].item_count, 2);
  assert.deepEqual(entries[0].counts, { action: 1, decision: 1 });
  assert.equal(entries[3].partial, true);
  // The limit drops old automatic versions but never approved ones.
  const bounded = buildMinutesHistory(
    [
      snapshot("s1", 1, "live"),
      snapshot("s2", 2, "final", "2026-12-03T02:30:00.000Z"),
      snapshot("s4", 4, "final"),
    ],
    [
      {
        id: "e3",
        revision: 3,
        created_at: "2026-12-03T03:00:00.000Z",
        items: [],
      },
    ],
    4,
    1,
  );
  assert.deepEqual(
    bounded.map((e) => e.id),
    ["s4", "s2"],
  );
});

test("stored payloads are parsed defensively", () => {
  assert.deepEqual(parseVersionItems(null), []);
  assert.deepEqual(parseVersionItems({}), []);
  const parsed = parseVersionItems([
    item({}),
    { id: 1 },
    null,
    { ...item({}), kind: "bogus" },
  ]);
  assert.equal(parsed.length, 1);
});

// ---- Store integration ---------------------------------------------------

const roots: string[] = [];
const stores: MeetingStore[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "meetive-history-"));
  roots.push(root);
  const store = new MeetingStore(join(root, "meeting"), {
    title: "이력 <테스트>",
    stt_mode: "local",
    auto_summary: true,
    glossary: [],
  });
  stores.push(store);
  return { root, store };
}
function capture(store: MeetingStore) {
  const sid = store.start();
  for (let i = 0; i < 4; i++) {
    const pcm = Buffer.alloc(16000);
    for (let j = 0; j < 8000; j++)
      pcm.writeInt16LE(Math.round(2000 * Math.sin(j * 0.2)), j * 2);
    store.append(sid, pcm);
  }
  store.stop(sid);
}
function recognize(store: MeetingStore) {
  const task = store.claimUnit()!;
  const result: SttResult = {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [
      {
        start_sample: task.request.owned_start_sample,
        end_sample: task.request.owned_end_sample,
        text: "금요일까지 보고서를 작성합니다.",
        timing_precision_ms: 100,
      },
    ],
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  assert.equal(store.acceptStt(task.request, result), true);
}
function summarize(store: MeetingStore, final = false) {
  store.requestSummary(final);
  const task = store.prepareSummary()!;
  const first = task.request.segments[0];
  const result: SummaryResult = {
    changes: [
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
    ],
    model_info: { engine: "test", model: "test", revision: "test" },
  };
  assert.equal(store.acceptSummary(task, result), true);
}

test("store history covers snapshots, approval and manual edits with full content", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  summarize(store, true);
  store.approve(store.meeting.summary_revision);
  const target = store.items()[0];
  store.editItem(target.id, target.revision, {
    title: "보고서 초안 작성",
    assignee_text: "박",
  });
  assert.equal(store.meeting.minutes_state, "draft");

  const history = store.minutesHistory();
  assert.deepEqual(
    history.map((e) => e.kind),
    ["manual", "approved"],
  );
  assert.equal(history[0].current, true);
  assert.equal(history[0].revision, store.meeting.summary_revision);
  assert.ok(history[1].approved_at);

  // The approved version keeps the original content; diff against current shows the edit.
  const approved = store.minutesVersion(history[1].id);
  assert.equal(approved.items[0].title, "보고서 작성");
  const diff = diffMinutes(approved.items, store.items());
  assert.deepEqual(diff.changed[0].fields, ["title", "assignee_text"]);
  const manual = store.minutesVersion(history[0].id);
  assert.equal(manual.entry.kind, "manual");
  assert.equal(manual.items[0].title, "보고서 초안 작성");
  assert.throws(() => store.minutesVersion("missing"), /찾을 수 없습니다/);
});

test("manual edit versions are bounded", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  summarize(store);
  for (let index = 0; index <= MINUTES_EDIT_LIMIT + 2; index++) {
    const current = store.items()[0];
    store.editItem(current.id, current.revision, { detail: `수정 ${index}` });
  }
  const count = (
    store.db.prepare("SELECT count(*) n FROM minutes_edits").get() as {
      n: number;
    }
  ).n;
  assert.equal(count, MINUTES_EDIT_LIMIT);
  const newest = store.minutesHistory()[0];
  assert.equal(
    store.minutesVersion(newest.id).items[0].detail,
    `수정 ${MINUTES_EDIT_LIMIT + 2}`,
  );
});

test("pre-upgrade meetings gain the history table and keep snapshot history", async () => {
  const { root, store } = setup();
  capture(store);
  recognize(store);
  summarize(store, true);
  store.approve(store.meeting.summary_revision);
  // Simulate a meeting file written before the history table existed.
  store.db.exec("DROP TABLE minutes_edits");
  const legacyArchive = join(root, "legacy.meetive");
  await exportBundle(store, legacyArchive);
  store.close();
  stores.splice(stores.indexOf(store), 1);

  const reopened = new MeetingStore(join(root, "meeting"));
  stores.push(reopened);
  assert.deepEqual(
    reopened.minutesHistory().map((e) => e.kind),
    ["approved"],
  );
  const current = reopened.items()[0];
  reopened.editItem(current.id, current.revision, { title: "수정본" });
  assert.deepEqual(
    reopened.minutesHistory().map((e) => e.kind),
    ["manual", "approved"],
  );

  // Archives with the new table and legacy archives without it both import.
  const archive = join(root, "current.meetive");
  await exportBundle(reopened, archive);
  const imported = new MeetingStore(
    await importBundle(archive, join(root, "imported"), new Set()),
  );
  stores.push(imported);
  assert.deepEqual(
    imported.minutesHistory().map((e) => e.kind),
    ["manual", "approved"],
  );
  const legacy = new MeetingStore(
    await importBundle(legacyArchive, join(root, "legacy"), new Set()),
  );
  stores.push(legacy);
  assert.deepEqual(
    legacy.minutesHistory().map((e) => e.kind),
    ["approved"],
  );
});

test("clipboard text stays the Markdown export and HTML carries the same items", () => {
  const { store } = setup();
  capture(store);
  recognize(store);
  summarize(store, true);
  const markdown = store.markdown("minutes");
  assert.match(markdown, /^# 이력 <테스트>\n/);
  assert.match(
    markdown,
    /## 할 일\n\n- \*\*보고서 작성\*\* — 금요일까지 작성\n  담당: 미정 \/ 기한: 금요일\n  상태: 제안됨 \/ 근거: 0:00 \(/,
  );
  const html = renderMinutesHtml(store.detail());
  assert.match(html, /<h1>이력 &lt;테스트&gt;<\/h1>/);
  assert.match(html, /<strong>보고서 작성<\/strong>/);
  assert.match(html, /담당: 미정 · 기한: 금요일 · 상태: 제안됨 · 근거: 00:00/);
  assert.match(html, /<td>자동 초안·미확정<\/td>/);
});

test.after(() => {
  for (const store of stores)
    try {
      store.close();
    } catch {}
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
