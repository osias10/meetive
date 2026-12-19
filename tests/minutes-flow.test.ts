import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MeetingStore } from "../src/core/store.ts";
import { exportBundle, importBundle } from "../src/core/bundle.ts";
import { validateSummaryResult } from "../src/inference/validation.ts";
import { SummaryClient, summaryRequestBody } from "../src/inference/remote.ts";
import { SUMMARY_OUTPUT_SCHEMA } from "../src/inference/summary-prompt.ts";
import {
  FLOW_EMPTY_TEXT,
  layoutMinutesFlow,
  renderFlowHtml,
  wrapText,
} from "../src/shared/minutes-flow.ts";
import { renderMinutesHtml } from "../src/shared/minutes-document.ts";
import type {
  ItemKind,
  SttResult,
  SummaryChange,
  SummaryItem,
  SummaryRequest,
  SummaryResult,
} from "../src/shared/contracts.ts";

const STATES: Record<ItemKind, string> = {
  topic: "active",
  proposal: "proposed",
  decision: "decided",
  action: "assigned",
  question: "open",
  hold: "on_hold",
};
const modelInfo = { engine: "fixture", model: "fixture", revision: "1" };

// ---- Validation ---------------------------------------------------------------

const request: SummaryRequest = {
  request_id: "summary-1",
  mode: "live",
  meeting_date: "2026-10-10",
  timezone: "Asia/Seoul",
  glossary: [],
  items: [],
  segments: [
    { id: "segment-1", revision: 1, text: "논의", start_sample: 0, end_sample: 16000 },
  ],
};
function change(
  key: string,
  kind: ItemKind,
  links: Partial<SummaryChange> = {},
): SummaryChange {
  return {
    op: "add",
    client_key: key,
    kind,
    state: STATES[kind],
    title: key,
    detail: "",
    assignee_text: null,
    due_text: null,
    due_at: null,
    evidence: [{ segment_id: "segment-1", revision: 1 }],
    ...links,
  };
}
function existing(
  id: string,
  kind: ItemKind,
  links: Partial<SummaryItem> = {},
): SummaryItem {
  const { op: _op, client_key: _key, ...rest } = change(id, kind);
  return {
    ...rest,
    id,
    revision: 1,
    manual_locked: false,
    needs_review: false,
    invalidated: false,
    ...links,
  };
}

test("old summary responses without link fields validate unchanged", () => {
  const result: SummaryResult = {
    changes: [change("t", "topic"), change("p", "proposal")],
    model_info: modelInfo,
  };
  const validated = validateSummaryResult(structuredClone(result), request);
  assert.deepEqual(validated, result);
  assert.ok(validated.changes.every((c) => !("topic_item_id" in c)));
});

test("link references resolve within one response and bad ones are dropped", () => {
  const withItems: SummaryRequest = {
    ...request,
    items: [existing("old-topic", "topic"), existing("old-decision", "decision")],
  };
  const validated = validateSummaryResult(
    {
      changes: [
        change("p", "proposal", { topic_item_id: "t", derived_from_item_ids: [] }),
        change("t", "topic", { topic_item_id: "old-topic", derived_from_item_ids: [] }),
        change("d", "decision", {
          topic_item_id: "t",
          derived_from_item_ids: ["p", "missing", "d", "old-topic", "bad id!"],
        }),
        change("a", "action", {
          topic_item_id: "p",
          derived_from_item_ids: ["d", "old-decision", "p", "d"],
        }),
      ],
      model_info: modelInfo,
    },
    withItems,
  );
  const [p, t, d, a] = validated.changes;
  assert.equal(p.topic_item_id, "t"); // forward reference to a later add
  assert.equal(t.topic_item_id, null); // a topic never belongs to a topic
  assert.deepEqual(d.derived_from_item_ids, ["p"]); // unknown, self, wrong kind, malformed
  assert.equal(a.topic_item_id, null); // not a topic
  assert.deepEqual(a.derived_from_item_ids, ["d", "old-decision", "p"]); // deduped, ≤ 3
});

test("cyclic and ambiguous link references are dropped", () => {
  const withItems: SummaryRequest = {
    ...request,
    items: [
      existing("d-1", "decision", { derived_from_item_ids: ["d-2"] }),
      existing("d-2", "decision"),
      existing("p-1", "proposal"),
    ],
  };
  const update: SummaryChange = {
    ...change("unused", "decision", { derived_from_item_ids: ["d-1"] }),
    op: "update",
    client_key: undefined,
    item_id: "d-2",
  };
  delete update.client_key;
  const validated = validateSummaryResult(
    {
      changes: [
        update,
        change("p-1", "proposal"), // client_key equal to an existing id
        change("d-new", "decision", { derived_from_item_ids: ["p-1"] }),
        change("x", "proposal", { derived_from_item_ids: ["y"] }),
        change("y", "proposal", { derived_from_item_ids: ["x"] }),
      ],
      model_info: modelInfo,
    },
    withItems,
  );
  assert.deepEqual(validated.changes[0].derived_from_item_ids, []);
  assert.deepEqual(validated.changes[2].derived_from_item_ids, []);
  assert.deepEqual(validated.changes[3].derived_from_item_ids, ["y"]);
  assert.deepEqual(validated.changes[4].derived_from_item_ids, []);
});

test("strict output schema requires the link fields; server requests never carry them", async () => {
  const properties = SUMMARY_OUTPUT_SCHEMA.properties.changes.items;
  assert.ok(properties.required.includes("topic_item_id"));
  assert.ok(properties.required.includes("derived_from_item_ids"));
  const linked: SummaryRequest = {
    ...request,
    items: [existing("p-1", "proposal", { topic_item_id: "t", derived_from_item_ids: ["q"] })],
  };
  const body = JSON.parse(summaryRequestBody(linked));
  assert.ok(!("topic_item_id" in body.items[0]));
  assert.ok(!("derived_from_item_ids" in body.items[0]));
  assert.equal(body.items[0].id, "p-1");

  let header: string | undefined;
  const server = createServer((incoming, response) => {
    header = incoming.headers["x-meetive-features"] as string | undefined;
    incoming.resume();
    incoming.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ changes: [], model_info: modelInfo }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const client = new SummaryClient({ serverUrl: `http://127.0.0.1:${port}`, apiKey: "test" });
    assert.deepEqual((await client.summarize(request)).changes, []);
    assert.equal(header, "summary-links");
  } finally {
    server.close();
  }
});

// ---- Store, snapshots, bundles ---------------------------------------------------

const roots: string[] = [];
const stores: MeetingStore[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "meetive-flow-"));
  roots.push(root);
  const store = new MeetingStore(join(root, "meeting"), {
    title: "흐름도",
    stt_mode: "local",
    auto_summary: true,
    glossary: [],
  });
  stores.push(store);
  const sid = store.start();
  for (let i = 0; i < 4; i++) {
    const pcm = Buffer.alloc(16000);
    for (let j = 0; j < 8000; j++)
      pcm.writeInt16LE(Math.round(2000 * Math.sin(j * 0.2)), j * 2);
    store.append(sid, pcm);
  }
  store.stop(sid);
  const unit = store.claimUnit()!;
  const stt: SttResult = {
    type: "result",
    job_id: unit.request.job_id,
    attempt_generation: unit.request.attempt_generation,
    segments: [
      {
        start_sample: unit.request.owned_start_sample,
        end_sample: unit.request.owned_end_sample,
        text: "배포 일정을 정하고 담당자를 지정합니다.",
        timing_precision_ms: 100,
      },
    ],
    model_info: modelInfo,
  };
  assert.equal(store.acceptStt(unit.request, stt), true);
  return { root, store };
}
function summarize(store: MeetingStore, changes: (segment: { id: string; revision: number }) => SummaryChange[]) {
  store.requestSummary(false);
  const task = store.prepareSummary()!;
  const segment = task.request.segments[0];
  const evidence = [{ segment_id: segment.id, revision: segment.revision }];
  const result = validateSummaryResult(
    {
      changes: changes(segment).map((c) => ({ ...c, evidence })),
      model_info: modelInfo,
    },
    task.request,
  );
  assert.equal(store.acceptSummary(task, result), true);
}
const byTitle = (items: SummaryItem[], title: string) =>
  items.find((item) => item.title === title)!;

test("store resolves links, keeps them through edits, snapshots and bundles", async () => {
  const { root, store } = setup();
  summarize(store, () => [
    change("action", "action", { topic_item_id: "topic", derived_from_item_ids: ["decision"] }),
    change("topic", "topic", { topic_item_id: null, derived_from_item_ids: [] }),
    change("proposal", "proposal", { topic_item_id: "topic", derived_from_item_ids: [] }),
    change("decision", "decision", { topic_item_id: "topic", derived_from_item_ids: ["proposal"] }),
  ]);
  let items = store.items();
  const topic = byTitle(items, "topic");
  const proposal = byTitle(items, "proposal");
  const decision = byTitle(items, "decision");
  const action = byTitle(items, "action");
  assert.equal(action.topic_item_id, topic.id);
  assert.deepEqual(action.derived_from_item_ids, [decision.id]);
  assert.deepEqual(decision.derived_from_item_ids, [proposal.id]);
  assert.ok(!("topic_item_id" in topic));

  // A later update without links (null/[] or an old server) keeps the stored links.
  summarize(store, () => [
    {
      ...change("unused", "proposal", { derived_from_item_ids: [] }),
      op: "update",
      client_key: undefined,
      item_id: proposal.id,
      title: "proposal v2",
    },
  ]);
  items = store.items();
  assert.equal(byTitle(items, "proposal v2").topic_item_id, topic.id);

  // Manual edits keep links, and the edit-history copy carries them.
  store.editItem(action.id, action.revision, { title: "action edited" });
  const edited = byTitle(store.items(), "action edited");
  assert.deepEqual(edited.derived_from_item_ids, [decision.id]);
  const history = store.minutesHistory();
  const manual = store.minutesVersion(history[0].id);
  assert.equal(byTitle(manual.items, "action edited").topic_item_id, topic.id);
  const snapshot = store.minutesVersion(
    history.find((entry) => entry.source === "snapshot")!.id,
  );
  assert.deepEqual(byTitle(snapshot.items, "decision").derived_from_item_ids, [proposal.id]);

  const archive = join(root, "flow.meetive");
  await exportBundle(store, archive);
  const imported = new MeetingStore(await importBundle(archive, join(root, "imported"), new Set()));
  stores.push(imported);
  const importedAction = byTitle(imported.items(), "action edited");
  assert.equal(importedAction.topic_item_id, topic.id);
  assert.deepEqual(importedAction.derived_from_item_ids, [decision.id]);
  const layout = layoutMinutesFlow(imported.items(), imported.detail().segments);
  assert.deepEqual(
    layout.edges.map((edge) => [edge.type, edge.from, edge.to]).sort(),
    [
      ["derived", decision.id, action.id],
      ["derived", proposal.id, decision.id],
    ].sort(),
  );
});

test("meetings and bundles without links still import and fall back to inferred groups", async () => {
  const { root, store } = setup();
  summarize(store, () => [change("topic", "topic"), change("decision", "decision")]);
  const archive = join(root, "legacy.meetive");
  await exportBundle(store, archive);
  const imported = new MeetingStore(await importBundle(archive, join(root, "imported"), new Set()));
  stores.push(imported);
  const layout = layoutMinutesFlow(imported.items(), imported.detail().segments);
  assert.equal(layout.groups.length, 1);
  assert.equal(layout.groups[0].nodes[0].inferred, true);
  assert.equal(layout.edges.length, 0);
});

// ---- Layout -----------------------------------------------------------------

function item(
  id: string,
  kind: ItemKind,
  segment: string,
  links: Partial<SummaryItem> = {},
): SummaryItem {
  return {
    ...existing(id, kind, links),
    title: links.title ?? id,
    evidence: [{ segment_id: segment, revision: 1 }],
  };
}
const segments = [0, 1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, start_ms: n * 60000 }));

test("layout groups by explicit topic, infers by time otherwise, never invents arrows", () => {
  const items = [
    item("t1", "topic", "s1"),
    item("t2", "topic", "s3"),
    item("p1", "proposal", "s1", { topic_item_id: "t1" }),
    item("d1", "decision", "s4", { topic_item_id: "t1", derived_from_item_ids: ["p1"] }),
    item("a1", "action", "s5", { derived_from_item_ids: ["d1"] }),
    item("q0", "question", "s0"),
    item("h1", "hold", "s3", { topic_item_id: "missing" }),
  ];
  const layout = layoutMinutesFlow(items, segments);
  const group = (id: string) =>
    layout.groups.find((g) => g.nodes.some((n) => n.id === id))!;
  const node = (id: string) => group(id).nodes.find((n) => n.id === id)!;
  assert.deepEqual(layout.groups.map((g) => g.id), ["t1", "t2", "flow-other"]);
  assert.equal(group("d1").id, "t1");
  assert.equal(node("d1").inferred, false);
  assert.equal(group("a1").id, "t2"); // nearest preceding topic at 3:00
  assert.equal(node("a1").inferred, true);
  assert.equal(group("h1").id, "t2"); // unknown topic falls back too
  assert.equal(group("q0").id, "flow-other"); // before any topic
  assert.equal(node("q0").inferred, false);
  assert.deepEqual(
    layout.edges.map((e) => `${e.from}>${e.to}:${e.group ?? "cross"}`),
    ["p1>d1:t1", "d1>a1:cross"],
  );
  // Columns: proposal/question → decision/hold → action.
  assert.ok(node("p1").x < node("d1").x);
  assert.equal(node("h1").x, node("d1").x);
  assert.ok(node("d1").x < node("a1").x);
});

test("layout is stable, hides invalidated items and ignores bad stored links", () => {
  const items = [
    item("t1", "topic", "s0"),
    item("p1", "proposal", "s1", { topic_item_id: "t1" }),
    item("p2", "proposal", "s2", { topic_item_id: "t1", derived_from_item_ids: ["p3"] }),
    item("p3", "proposal", "s3", { topic_item_id: "t1", derived_from_item_ids: ["p2"] }),
    item("gone", "proposal", "s1", { topic_item_id: "t1", invalidated: true }),
    item("d1", "decision", "s4", {
      topic_item_id: "t1",
      derived_from_item_ids: ["gone", "d1", "t1", "p1"],
    }),
    item("d2", "decision", "s5", { topic_item_id: "t1", supersedes_item_id: "d1" }),
    item("d3", "decision", "s5", { topic_item_id: "t1", supersedes_item_id: "gone" }),
  ];
  const layout = layoutMinutesFlow(items, segments);
  const reversed = layoutMinutesFlow([...items].reverse(), [...segments].reverse());
  assert.deepEqual(reversed, layout);
  const ids = layout.groups.flatMap((g) => g.nodes.map((n) => n.id));
  assert.ok(!ids.includes("gone"));
  assert.deepEqual(ids, ["p1", "p2", "p3", "d1", "d2", "d3"]); // by evidence time, then id
  const edges = layout.edges.map((e) => `${e.type}:${e.from}>${e.to}`);
  assert.deepEqual(edges, [
    "derived:p3>p2", // the stored cycle keeps only its first edge
    "derived:p1>d1",
    "supersedes:d2>d1",
  ]);
  const superseded = layout.edges.find((e) => e.type === "supersedes")!;
  assert.equal(superseded.label?.text, "대체됨");
  // Adding an unrelated later item does not move earlier nodes in other columns' heads.
  const grown = layoutMinutesFlow(
    [...items, item("a9", "action", "s5", { topic_item_id: "t1" })],
    segments,
  );
  const position = (l: typeof layout, id: string) =>
    l.groups.flatMap((g) => g.nodes).find((n) => n.id === id)!;
  assert.deepEqual(
    [position(grown, "p1").x, position(grown, "p1").y],
    [position(layout, "p1").x, position(layout, "p1").y],
  );
});

test("flow SVG escapes all text and stays static", () => {
  const hostile = '<script>alert("x")</script> & \'quote\'';
  const items = [
    item("t1", "topic", "s0", { title: hostile }),
    item("a1", "action", "s1", {
      topic_item_id: "t1",
      title: hostile,
      assignee_text: "<b>박</b>",
      due_text: "금요일\u0000",
    }),
  ];
  const html = renderFlowHtml(items, segments);
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("<b>"));
  assert.ok(!/\son[a-z]+=/i.test(html));
  assert.ok(!/(href|src)=/i.test(html));
  assert.ok(!html.includes("\u0000"));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(renderFlowHtml([], segments), new RegExp(FLOW_EMPTY_TEXT));
  assert.deepEqual(wrapText("가나다라마바사아자차카타파하", 60, 12, 2), ["가나다라마", "바사아자…"]);
});

test("minutes HTML is unchanged unless the flow is requested", () => {
  const input = {
    meeting: {
      title: "회의",
      created_at: "2026-10-10T00:00:00.000Z",
      started_at: null,
      stt_mode: "local" as const,
      minutes_state: "draft" as const,
      summary_revision: 1,
      pending_units: 0,
    },
    items: [item("t1", "topic", "s0"), item("d1", "decision", "s1", { topic_item_id: "t1" })],
    segments: segments.map((s) => ({ ...s, text: "발언" })),
    gaps: [],
    snapshots: [],
  };
  const plain = renderMinutesHtml(input);
  assert.ok(!plain.includes("흐름도"));
  assert.ok(!plain.includes("<svg"));
  const withFlow = renderMinutesHtml(input, { includeFlow: true });
  assert.match(withFlow, /<h2>흐름도<\/h2>/);
  assert.equal(withFlow.replace(/<section class="flow">[\s\S]*?<\/section>\n/, ""), plain);
});

test.after(() => {
  for (const store of stores)
    try {
      store.close();
    } catch {}
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
