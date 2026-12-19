import { test } from "node:test";
import assert from "node:assert/strict";
import {
  escapeHtml,
  minutesHasGaps,
  renderMinutesHtml,
  renderPrintDocument,
  renderTranscriptHtml,
  safeFileStem,
  type MinutesDocumentInput,
} from "../src/shared/minutes-document.ts";
import type { SummaryItem } from "../src/shared/contracts.ts";
import { MeetingStore } from "../src/core/store.ts";
import {
  EXPORT_KIND_ORDER,
  ITEM_KIND_LABELS,
  ITEM_STATE_LABELS,
  itemStateLabel,
} from "../src/shared/minutes-labels.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("one label map drives panel labels, Markdown and HTML sections", () => {
  assert.deepEqual(ITEM_KIND_LABELS, {
    topic: "주요 논의",
    proposal: "제안",
    decision: "결정사항",
    action: "할 일",
    question: "확인할 내용",
    hold: "보류",
  });
  const root = mkdtempSync(join(tmpdir(), "meetive-labels-"));
  const store = new MeetingStore(join(root, "meeting"), {
    title: "라벨",
    stt_mode: "local",
    auto_summary: false,
    glossary: [],
  });
  try {
    // One known state per kind, plus an unknown state that must stay raw.
    const stateFor: Record<string, string> = {
      topic: "active",
      proposal: "accepted",
      decision: "superseded",
      action: "completed",
      question: "resolved",
      hold: "mystery_state",
    };
    const items = EXPORT_KIND_ORDER.map((kind) => ({
      id: kind,
      payload: JSON.stringify(
        item({ id: kind, kind, state: stateFor[kind], title: `${kind} 항목` }),
      ),
    }));
    for (const row of items)
      store.db
        .prepare("INSERT INTO items VALUES(?,?)")
        .run(row.id, row.payload);
    const markdown = store.markdown("minutes");
    const html = renderMinutesHtml(store.detail());
    let previous = -1;
    for (const kind of EXPORT_KIND_ORDER) {
      const at = markdown.indexOf(`\n## ${ITEM_KIND_LABELS[kind]}\n`);
      assert.ok(at > previous, `Markdown section ${kind}`);
      previous = at;
      assert.match(html, new RegExp(`<h2>${ITEM_KIND_LABELS[kind]} `));
    }
    assert.doesNotMatch(markdown + html, /핵심 논의|확인 사항/);
    // Markdown (and so clipboard text) and HTML take state names from the same map.
    for (const state of Object.values(stateFor)) {
      const label = itemStateLabel(state);
      assert.equal(label, ITEM_STATE_LABELS[state] ?? state);
      assert.ok(markdown.includes(`  상태: ${label} / 근거:`), state);
      assert.ok(html.includes(`상태: ${label} · 근거:`), state);
    }
    assert.ok(markdown.includes("상태: mystery_state /"));
    assert.doesNotMatch(
      markdown,
      /상태: (active|accepted|superseded|completed|resolved) /,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function item(patch: Partial<SummaryItem>): SummaryItem {
  return {
    id: "item-1",
    revision: 1,
    kind: "decision",
    state: "decided",
    title: "결정",
    detail: "",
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
function input(
  patch: Partial<MinutesDocumentInput> = {},
): MinutesDocumentInput {
  return {
    meeting: {
      title: "주간 회의",
      created_at: "2026-12-03T05:00:00.000Z",
      started_at: "2026-12-03T05:05:00.000Z",
      stt_mode: "local",
      minutes_state: "draft",
      summary_revision: 3,
      pending_units: 0,
    },
    items: [],
    segments: [],
    gaps: [],
    snapshots: [],
    ...patch,
  };
}

test("escapeHtml neutralizes markup and both quote styles", () => {
  assert.equal(
    escapeHtml(`<script>alert("x")</script> & 'y'`),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;",
  );
  assert.equal(escapeHtml(null), "");
});

test("minutes HTML escapes every user and model string", () => {
  const html = renderMinutesHtml(
    input({
      meeting: {
        ...input().meeting,
        title: `<script>alert(1)</script>"제목'`,
      },
      items: [
        item({
          kind: "action",
          state: "assigned",
          title: `<img src=x onerror="alert(1)">`,
          detail: `<a href="javascript:alert(1)">링크</a>\n둘째 줄`,
          assignee_text: `<b>김</b>`,
          due_text: `"금요일"`,
          evidence: [{ segment_id: "s1", revision: 1 }],
        }),
      ],
      segments: [{ id: "s1", start_ms: 65_000, text: "<i>발언</i>" }],
    }),
    { includeTranscript: true },
  );
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /<a /i);
  assert.doesNotMatch(html, /<b>|<i>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;제목&#39;/);
  assert.match(html, /onerror=&quot;alert\(1\)&quot;/);
  assert.match(html, /담당: &lt;b&gt;김&lt;\/b&gt;/);
  assert.match(html, /기한: &quot;금요일&quot;/);
  // Multi-line detail keeps its line break without allowing markup.
  assert.match(html, /링크&lt;\/a&gt;<br>둘째 줄/);
  assert.match(html, /근거: 01:05/);
  assert.match(html, /\[01:05\]<\/span> &lt;i&gt;발언&lt;\/i&gt;/);
});

test("minutes HTML has sections in export order, labels, states and status", () => {
  const html = renderMinutesHtml(
    input({
      items: [
        item({ id: "a", kind: "action", state: "proposed", title: "할 일 A" }),
        item({ id: "t", kind: "topic", state: "active", title: "논의 T" }),
        item({ id: "d", kind: "decision", state: "decided", title: "결정 D" }),
        item({
          id: "x",
          kind: "hold",
          state: "on_hold",
          title: "숨김",
          invalidated: true,
        }),
      ],
    }),
  );
  const order = ["주요 논의", "결정사항", "할 일"].map((label) =>
    html.indexOf(`<h2>${label} `),
  );
  assert.ok(order.every((index) => index > 0));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.doesNotMatch(html, /보류|숨김/);
  assert.match(html, /상태: 진행 중/);
  assert.match(html, /상태: 결정됨/);
  assert.match(html, /담당: 미정 · 기한: 미정 · 상태: 제안됨/);
  assert.match(html, /<th scope="row">상태<\/th><td>자동 초안·미확정<\/td>/);
  assert.match(html, /<th scope="row">버전<\/th><td>3<\/td>/);
  assert.match(html, /<th scope="row">인식<\/th><td>이 PC<\/td>/);
  assert.match(html, /2026년 12월 3일/);
  assert.doesNotMatch(html, /누락/);
  assert.doesNotMatch(html, /녹취록/);

  const approved = renderMinutesHtml(
    input({ meeting: { ...input().meeting, minutes_state: "approved" } }),
  );
  assert.match(approved, /<td>사용자 확정<\/td>/);
  assert.match(approved, /인식된 발언 또는 생성된 회의록 항목이 없습니다/);
});

test("missing-section warning follows the Markdown export rule", () => {
  assert.equal(minutesHasGaps(input()), false);
  for (const variant of [
    input({ gaps: [{}] }),
    input({ meeting: { ...input().meeting, pending_units: 2 } }),
    input({ snapshots: [{ revision: 3, partial: true }] }),
  ]) {
    assert.equal(minutesHasGaps(variant), true);
    assert.match(renderMinutesHtml(variant), /class="warning".*누락되었습니다/);
  }
  // A partial snapshot of another revision does not count.
  assert.equal(
    minutesHasGaps(input({ snapshots: [{ revision: 2, partial: true }] })),
    false,
  );
});

test("evidence without a transcript segment is labelled, not dropped", () => {
  const html = renderMinutesHtml(
    input({
      items: [item({ evidence: [{ segment_id: "gone", revision: 1 }] })],
    }),
  );
  assert.match(html, /근거: 시점 확인 불가/);
});

test("print document is static, locked down and uses Korean system fonts", () => {
  const doc = renderPrintDocument(
    renderMinutesHtml(input(), { generatedAt: "2026-12-03T06:00:00.000Z" }),
    `<title>회의`,
  );
  assert.match(doc, /^<!doctype html>/);
  assert.match(
    doc,
    /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'/,
  );
  assert.match(doc, /<title>&lt;title&gt;회의<\/title>/);
  assert.match(doc, /Malgun Gothic/);
  assert.match(doc, /size: A4/);
  assert.match(doc, /Meetive에서 .*만든 문서입니다/);
  assert.doesNotMatch(doc, /<script|https?:\/\/|@import|url\(/i);
});

test("transcript HTML lists segments with offsets", () => {
  const html = renderTranscriptHtml(
    input({
      segments: [
        { id: "a", start_ms: 0, text: "첫 발언" },
        { id: "b", start_ms: 3_723_000, text: "한 시간 뒤" },
      ],
    }),
  );
  assert.match(html, /<h2>녹취록<\/h2>/);
  assert.match(html, /\[00:00\]<\/span> 첫 발언/);
  assert.match(html, /\[1:02:03\]<\/span> 한 시간 뒤/);
  assert.doesNotMatch(html, /버전/);
});

test("safeFileStem produces Windows-safe PDF names", () => {
  assert.equal(safeFileStem(`a/b:c*d?"e<f>g|h`), "a_b_c_d__e_f_g_h");
  assert.equal(safeFileStem("  주간 회의.  "), "주간 회의");
  assert.equal(safeFileStem(""), "Meetive");
  assert.equal(safeFileStem("CON"), "Meetive");
  assert.equal(safeFileStem("가".repeat(200)).length, 80);
});
