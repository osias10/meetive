import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { MeetingStore } from "../src/core/store.ts";

const controlledWorker = `
const {parentPort} = require('node:worker_threads');
let clock = 0, sequence = 0;
const intervals = new Map();
Date.now = () => clock;
global.setInterval = (callback, delay) => { const id = ++sequence; intervals.set(id, {callback, delay}); return id; };
global.clearInterval = id => intervals.delete(id);
parentPort.on('message', message => {
  if (message.control !== 'summary-tick') return;
  clock = message.now;
  for (const timer of intervals.values()) if (timer.delay === 1000) timer.callback();
  setImmediate(() => parentPort.postMessage({id: message.controlId, result: null}));
});
import(${JSON.stringify(new URL("../src/core/worker.ts", import.meta.url).href)}).catch(error => { throw error; });
`;

function seed(directory: string, autoSummary: boolean) {
  const store = new MeetingStore(directory, {
    title: "직접 요약 작업 시험", stt_mode: "local", auto_summary: autoSummary, glossary: [],
  });
  const stream = store.start();
  store.append(stream, Buffer.alloc(16_000, 20));
  store.stop(stream);
  const task = store.claimUnit()!;
  store.acceptStt(task.request, {
    type: "result", job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [{ start_sample: 0, end_sample: 8_000, text: "월요일에 배포합니다.", timing_precision_ms: 100 }],
    model_info: { engine: "fixture", model: "fixture", revision: "fixture" },
  });
  if (!autoSummary) store.db.exec(
    "UPDATE units SET state='failed',attempts=3,error='keep failed STT'; UPDATE work SET state='failed',attempts=3,error='failed old summary'",
  );
  const id = store.meeting.id;
  store.close();
  return id;
}

async function waitFor(accept: () => boolean, message: string) {
  const deadline = Date.now() + 4_000;
  while (!accept()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
}

async function fixture(t: TestContext, { holdTokens = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "meetive-vllm-worker-"));
  const storage = join(root, "meetings");
  const directory = join(storage, "automatic");
  const mid = seed(directory, true);
  const failedDirectory = join(storage, "failed");
  seed(failedDirectory, false);
  const requests: { path: string; auth: string | undefined; body: any; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => { body += data; });
    request.on("end", () => {
      const entry = { path: request.url!, auth: request.headers.authorization, body: JSON.parse(body), response };
      requests.push(entry);
      if (entry.path.endsWith("/tokenize") && !holdTokens) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ count: 100, tokens: [1, 2, 3], max_model_len: 8192 }));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const serverUrl = `http://127.0.0.1:${address.port}/tenant/v1`;
  const worker = new Worker(controlledWorker, {
    eval: true, execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root, storageDirectory: storage, storageRoots: [], nativeDirectory: join(root, "native"),
      serverUrl: "", apiKey: "", lastSttMode: "local", summaryProvider: "vllm", vllmUrl: serverUrl,
      vllmApiKey: "", vllmModel: "old-model", summaryIntervalSeconds: 10,
    },
  });
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolveReady, reject) => { readyResolve = resolveReady; readyReject = reject; });
  const startup = setTimeout(() => readyReject(new Error("vLLM worker startup timed out")), 10_000);
  worker.on("error", (value) => {
    const error = value instanceof Error ? value : new Error(String(value));
    readyReject(error);
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  });
  worker.on("message", (message) => {
    if (message.ready) { clearTimeout(startup); readyResolve(); return; }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.result);
  });
  const send = (message: Record<string, unknown>) => new Promise<any>((resolveCall, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("vLLM worker RPC timed out")); }, 5_000);
    pending.set(id, { resolve: resolveCall, reject, timer });
    worker.postMessage(message.control ? { ...message, controlId: id } : { ...message, id });
  });
  const rpc = (method: string, ...args: unknown[]) => send({ method, args });
  const databases: DatabaseSync[] = [];
  t.after(async () => {
    clearTimeout(startup);
    try { await rpc("shutdown"); }
    finally {
      await worker.terminate();
      for (const item of pending.values()) clearTimeout(item.timer);
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      for (const db of databases) db.close();
      assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-vllm-worker-"));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await ready;
  const db = new DatabaseSync(join(directory, "meeting.sqlite"), { readOnly: true });
  const failedDb = new DatabaseSync(join(failedDirectory, "meeting.sqlite"), { readOnly: true });
  databases.push(db, failedDb);
  const work = () => db.prepare("SELECT * FROM work WHERE id=1").get()!;
  const chats = () => requests.filter((request) => request.path.endsWith("/chat/completions"));
  const tokens = () => requests.filter((request) => request.path.endsWith("/tokenize"));
  function reply(response: ServerResponse, value: unknown, status = 200, extraHeaders = {}) {
    response.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    response.end(JSON.stringify(value));
  }
  return {
    rpc, mid, work, failedDb, requests, chats, tokens, serverUrl, reply,
    tick: (now: number) => send({ control: "summary-tick", now }),
    async chat(index: number) {
      await waitFor(() => chats().length > index, `Missing chat request ${index}`);
      return chats()[index];
    },
    async answer(index: number) {
      const request = await this.chat(index);
      reply(request.response, { model: request.body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ changes: [] }) } }] });
      await waitFor(() => work().state !== "running", "Summary result did not settle");
    },
    async edit(text: string) {
      const detail = await rpc("getMeeting", mid);
      const segment = detail.segments[0];
      await rpc("editSegment", mid, segment.id, segment.revision, text);
    },
  };
}

test("local transcript summarizes directly without Meetive credentials or a vLLM API key", async (t) => {
  const f = await fixture(t);
  const settings = (await f.rpc("getState")).settings;
  assert.equal(settings.server_url, "");
  assert.equal(settings.has_api_key, false);
  assert.equal(settings.has_vllm_api_key, false);
  assert.equal(settings.summary_provider, "vllm");
  await f.tick(0);
  assert.equal((await f.chat(0)).auth, undefined);
  await f.answer(0);
  assert.equal(f.work().processed_seq, 1);
  assert.equal((await f.rpc("getMeeting", f.mid)).meeting.summary_revision, 1);
  await f.rpc("updateSettings", { vllmModel: "new-model" });
  await f.tick(60_000);
  assert.equal(f.chats().length, 1, "changing model must not re-summarize completed history");
});

test("connection changes keep tokenize and generation requests pinned and never retry failed STT", async (t) => {
  const f = await fixture(t, { holdTokens: true });
  await f.tick(0);
  await waitFor(() => f.tokens().length === 1, "Missing token request");
  const generation = f.work().generation;
  const failedUnit = f.failedDb.prepare("SELECT * FROM units").get();
  await f.rpc("updateSettings", { vllmModel: "next-model", vllmApiKey: "next-key" });
  assert.equal(f.work().state, "running");
  assert.equal(f.work().generation, generation);
  assert.deepEqual(f.failedDb.prepare("SELECT * FROM units").get(), failedUnit);
  assert.equal(f.failedDb.prepare("SELECT state FROM work").get()!.state, "idle");
  f.reply(f.tokens()[0].response, { count: 100, tokens: [1, 2, 3], max_model_len: 8192 });
  const first = await f.chat(0);
  assert.equal(first.body.model, "old-model");
  assert.equal(first.auth, undefined);
  await f.answer(0);
  await f.edit("화요일에 배포합니다.");
  await f.tick(10_000);
  await waitFor(() => f.tokens().length === 2, "Missing next token request");
  assert.equal(f.tokens()[1].body.model, "next-model");
  assert.equal(f.tokens()[1].auth, "Bearer next-key");
  f.reply(f.tokens()[1].response, { count: 100, tokens: [1], max_model_len: 8192 });
  assert.equal((await f.chat(1)).body.model, "next-model");
  await f.answer(1);
  assert.equal(f.work().processed_seq, 2);
});

test("direct summary response cannot commit after an input transcript edit", async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  await f.chat(0);
  await f.edit("수요일로 정정합니다.");
  await f.answer(0);
  assert.equal(f.work().processed_seq, 0);
  assert.equal((await f.rpc("getMeeting", f.mid)).meeting.summary_revision, 0);
  await f.tick(10_000);
  assert.match(JSON.stringify((await f.chat(1)).body), /수요일로 정정합니다/);
  await f.answer(1);
  assert.equal(f.work().processed_seq, 2);
});

test("auth errors wait for a settings correction and busy responses honor Retry-After", async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  f.reply((await f.chat(0)).response, { error: { message: "bad credentials" } }, 401);
  await waitFor(() => f.work().state === "failed", "Auth error must require settings correction");
  await f.tick(60_000);
  assert.equal(f.chats().length, 1);
  assert.equal((await f.rpc("getState")).processing[f.mid], undefined, "failed minutes are not in progress");
  await f.rpc("updateSettings", { vllmApiKey: "fixed-key" });
  assert.ok((await f.rpc("getState")).processing[f.mid]?.minutes, "corrected settings bring the minutes back");
  await f.tick(60_000);
  const second = await f.chat(1);
  assert.equal(second.auth, "Bearer fixed-key");
  f.reply(second.response, { error: { message: "busy" } }, 429, { "Retry-After": "7" });
  await waitFor(() => f.work().state === "idle", "Busy response did not reschedule");
  // This read-only test connection can see failSummary's initial backoff before
  // the worker's synchronous transient-error override. Wait for its IPC barrier.
  await f.rpc("getState");
  assert.equal(f.work().available_at, 67_000);
  assert.equal(f.work().attempts, 0);
  await f.tick(66_999);
  assert.equal(f.work().state, "idle");
  assert.equal(f.chats().length, 2);
  await f.tick(67_000);
  await f.answer(2);
  assert.equal(f.work().processed_seq, 1);
});

test("corrected settings apply after an old in-flight request fails, and meeting detach cancels the retry", async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  const first = await f.chat(0);
  await f.rpc("updateSettings", { vllmApiKey: "corrected-before-response" });
  f.reply(first.response, { error: { message: "old key failed" } }, 401);
  await waitFor(() => f.work().state === "idle", "New settings should release old failure");
  await f.tick(0);
  const retry = await f.chat(1);
  assert.equal(retry.auth, "Bearer corrected-before-response");
  await f.rpc("detachMeeting", f.mid);
  const state = await f.rpc("getState");
  assert.equal(state.meetings.some((meeting: { id: string }) => meeting.id === f.mid), false);
  assert.equal(f.work().processed_seq, 0);
  await waitFor(() => retry.response.destroyed, "Canceled request did not close");
});

test("requested minutes precede automatic ones, and the open meeting precedes the others", async (t) => {
  const f = await fixture(t);
  const initial = await f.rpc("getState");
  assert.equal(initial.processing[f.mid]?.minutes?.state, "waiting", "minutes left from an earlier session are shown");
  const other = initial.meetings.find((meeting: { id: string }) => meeting.id !== f.mid).id;
  const otherWork = () => f.failedDb.prepare("SELECT * FROM work WHERE id=1").get()!;
  const edit = async (mid: string, text: string) => {
    const [segment] = (await f.rpc("getMeeting", mid)).segments;
    await f.rpc("editSegment", mid, segment.id, segment.revision, text);
  };
  const answer = async (index: number, work: () => Record<string, unknown>) => {
    const { body, response } = await f.chat(index);
    f.reply(response, { model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ changes: [] }) } }] });
    await waitFor(() => work().state !== "running", "Summary result did not settle");
    await f.rpc("getState");
    return JSON.stringify(body);
  };
  // The open meeting gets new speech while its slow automatic update is running.
  await f.rpc("viewMeeting", f.mid);
  await f.tick(0);
  await f.chat(0);
  await edit(f.mid, "열린 회의 발언");
  await edit(other, "요청한 회의 발언");
  await f.rpc("requestSummary", other, false);
  await answer(0, f.work);
  await f.tick(60_000);
  assert.match(await answer(1, otherWork), /요청한 회의 발언/);
  await f.tick(61_000);
  assert.match(await answer(2, f.work), /열린 회의 발언/);

  // Two requests: the open meeting is served first, although it is the newer one.
  await f.rpc("viewMeeting", other);
  await edit(f.mid, "다른 회의 수정");
  await edit(other, "열린 회의 수정");
  for (const mid of [f.mid, other]) await f.rpc("requestSummary", mid, false);
  await f.tick(120_000);
  assert.match(await answer(3, otherWork), /열린 회의 수정/);
  await f.tick(121_000);
  assert.match(await answer(4, f.work), /다른 회의 수정/);
});

test("minutes cut off at the output limit say when they stop, and a retry starts over", async (t) => {
  const f = await fixture(t);
  const cutOff = async (index: number) => {
    const { body, response } = await f.chat(index);
    f.reply(response, { model: body.model, choices: [{ finish_reason: "length", message: { role: "assistant", content: '{"changes":[' } }] });
    await waitFor(() => f.work().state !== "running", "Cut off result did not settle");
    return (await f.rpc("getMeeting", f.mid)).meeting;
  };
  await f.tick(0);
  let meeting = await cutOff(0);
  assert.equal(meeting.summary_state, "stale");
  assert.match(meeting.error, /다시 처리합니다/);
  await f.tick(60_000);
  meeting = await cutOff(1);
  assert.equal(meeting.summary_state, "error");
  assert.match(meeting.error, /출력 한도를 넘어 회의록 정리를 멈췄습니다/);
  assert.match(meeting.error, /vLLM 직접 연결은 한도가 고정/, "no server setting would help here");
  assert.doesNotMatch(meeting.error, /다시 처리합니다/);
  assert.equal((await f.rpc("getState")).processing[f.mid], undefined);
  await f.tick(120_000);
  assert.equal(f.chats().length, 2, "stopped work waits for the user");
  await f.rpc("retryMeeting", f.mid);
  assert.equal(f.work().batch_limit, 60);
  await f.tick(121_000);
  await f.answer(2);
  assert.equal((await f.rpc("getMeeting", f.mid)).meeting.error, null);
});

test("an unsupported tokenizer stops for configuration repair without shrinking summary input", async (t) => {
  const f = await fixture(t, { holdTokens: true });
  await f.tick(0);
  await waitFor(() => f.tokens().length === 1, "Missing tokenizer request");
  const batchLimit = f.work().batch_limit;
  f.reply(f.tokens()[0].response, { error: { message: "not supported" } }, 501);
  await waitFor(() => f.work().state === "failed", "Unsupported tokenizer should stop");
  assert.equal(f.work().batch_limit, batchLimit);
  assert.equal(f.chats().length, 0);
  await f.tick(60_000);
  assert.equal(f.tokens().length, 1);
});

test("empty final minutes need no summary server and unrelated gateway changes preserve direct backoff", async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  f.reply((await f.chat(0)).response, { error: { message: "busy" } }, 503, { "Retry-After": "60" });
  await waitFor(() => f.work().state === "idle", "Busy result did not settle");
  await f.rpc("getState");
  const before = f.work();
  const failedUnit = f.failedDb.prepare("SELECT * FROM units").get();
  await f.rpc("updateSettings", { serverUrl: "https://example.invalid", apiKey: "gateway-only-key" });
  assert.deepEqual(f.work(), before);
  assert.deepEqual(f.failedDb.prepare("SELECT * FROM units").get(), failedUnit);
  await f.rpc("updateSettings", { vllmUrl: "" });
  const empty = await f.rpc("createMeeting", { title: "무음 회의", stt_mode: "local", auto_summary: true, glossary: [] });
  await f.rpc("requestSummary", empty.meeting.id, true);
  await f.tick(0);
  const finished = await f.rpc("getMeeting", empty.meeting.id);
  assert.equal(finished.meeting.minutes_state, "review_ready");
  assert.equal(f.chats().length, 1);
});

test("cancelling drops the running minutes request, and only the user continues it", async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  const { response } = await f.chat(0);
  const closed = once(response, "close");
  assert.equal(await f.rpc("cancelProcessing", f.mid), true);
  await closed;
  let meeting = (await f.rpc("getMeeting", f.mid)).meeting;
  assert.equal(meeting.minutes_cancelled, true);
  assert.equal(meeting.summary_state, "stale");
  assert.equal(meeting.error, null, "stopping is not a failure");
  await f.edit("취소한 뒤 고친 발언");
  await f.rpc("updateSettings", { vllmModel: "new-model" });
  await f.tick(700_000);
  await f.tick(1_400_000);
  assert.equal(f.chats().length, 1);
  await f.rpc("retryMeeting", f.mid);
  assert.ok((await f.rpc("getState")).processing[f.mid]?.minutes);
  await f.tick(1_400_001);
  assert.match(JSON.stringify((await f.chat(1)).body), /취소한 뒤 고친 발언/);
  await f.answer(1);
  meeting = (await f.rpc("getMeeting", f.mid)).meeting;
  assert.equal(meeting.minutes_cancelled, false);
  assert.equal(meeting.summary_state, "current");
});
