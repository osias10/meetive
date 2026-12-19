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
import {
  DEFAULT_SUMMARY_INTERVAL_SECONDS,
  MIN_SUMMARY_INTERVAL_SECONDS,
  MAX_SUMMARY_INTERVAL_SECONDS,
  isSummaryIntervalSeconds,
  normalizeSummaryInterval,
} from "../src/shared/summary-settings.ts";
import type { SummaryRequest } from "../src/shared/contracts.ts";

test("summary interval defaults preserve legacy settings and reject non-integer or out-of-range values", () => {
  assert.equal(DEFAULT_SUMMARY_INTERVAL_SECONDS, 30);
  assert.equal(MIN_SUMMARY_INTERVAL_SECONDS, 10);
  assert.equal(MAX_SUMMARY_INTERVAL_SECONDS, 600);
  for (const value of [
    undefined,
    null,
    "30",
    "",
    true,
    NaN,
    Infinity,
    -1,
    0,
    9,
    10.5,
    601,
    {},
    [],
  ]) {
    assert.equal(isSummaryIntervalSeconds(value), false);
    assert.equal(normalizeSummaryInterval(value), 30);
  }
  for (const value of [10, 11, 30, 90, 599, 600]) {
    assert.equal(isSummaryIntervalSeconds(value), true);
    assert.equal(normalizeSummaryInterval(value), value);
  }
});

// Replace time only inside the test worker. Production scheduler/IPC/store/provider code is unmodified.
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
    title: "요약 예약 시험",
    stt_mode: "server",
    auto_summary: autoSummary,
    glossary: [],
  });
  const sid = store.start();
  store.append(sid, Buffer.alloc(16_000, 20));
  store.stop(sid);
  const task = store.claimUnit()!;
  store.acceptStt(task.request, {
    type: "result",
    job_id: task.request.job_id,
    attempt_generation: task.request.attempt_generation,
    segments: [
      {
        start_sample: 0,
        end_sample: 8_000,
        text: "다음 주에 배포합니다.",
        timing_precision_ms: 100,
      },
    ],
    model_info: { engine: "fixture", model: "fixture", revision: "fixture" },
  });
  if (!autoSummary) {
    store.db.exec(
      "UPDATE units SET state='failed',attempts=3,error='keep failed audio'; UPDATE work SET state='failed',attempts=3,error='keep failed summary'",
    );
  }
  const id = store.meeting.id;
  store.close();
  return id;
}

async function fixture(t: TestContext, interval?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "meetive-summary-settings-"));
  const storage = join(root, "meetings");
  const directory = join(storage, "automatic");
  const mid = seed(directory, true);
  const failedDirectory = join(storage, "failed");
  seed(failedDirectory, false);
  const requests: { body: SummaryRequest; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => {
      body += data;
    });
    request.on("end", () => {
      requests.push({ body: JSON.parse(body), response });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const worker = new Worker(controlledWorker, {
    eval: true,
    execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root,
      storageDirectory: storage,
      storageRoots: [],
      nativeDirectory: join(root, "native"),
      serverUrl,
      apiKey: "test-summary-key",
      lastSttMode: "server",
      summaryIntervalSeconds: interval,
    },
  });
  let sequence = 0;
  const pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolveReady, reject) => {
    readyResolve = resolveReady;
    readyReject = reject;
  });
  const startup = setTimeout(
    () => readyReject(new Error("Summary worker startup timed out")),
    10_000,
  );
  worker.on("error", (value) => {
    const error = value instanceof Error ? value : new Error(String(value));
    readyReject(error);
    for (const item of pending.values()) {
      clearTimeout(item.timeout);
      item.reject(error);
    }
    pending.clear();
  });
  worker.on("message", (message) => {
    if (message.ready) {
      clearTimeout(startup);
      readyResolve();
      return;
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timeout);
    if (message.error) item.reject(new Error(message.error));
    else item.resolve(message.result);
  });
  const send = (message: Record<string, unknown>) =>
    new Promise<any>((resolveCall, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `Summary worker request timed out: ${JSON.stringify(message)}`,
          ),
        );
      }, 5_000);
      pending.set(id, { resolve: resolveCall, reject, timeout });
      worker.postMessage(
        message.control ? { ...message, controlId: id } : { ...message, id },
      );
    });
  const rpc = (method: string, ...args: unknown[]) => send({ method, args });
  const databases: DatabaseSync[] = [];
  t.after(async () => {
    clearTimeout(startup);
    try {
      await rpc("shutdown");
    } finally {
      await worker.terminate();
      for (const item of pending.values()) clearTimeout(item.timeout);
      server.closeAllConnections();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
      for (const db of databases) db.close();
      assert.ok(
        resolve(root).startsWith(
          resolve(tmpdir()) + sep + "meetive-summary-settings-",
        ),
      );
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  });
  await ready;
  const db = new DatabaseSync(join(directory, "meeting.sqlite"), {
    readOnly: true,
  });
  const failedDb = new DatabaseSync(join(failedDirectory, "meeting.sqlite"), {
    readOnly: true,
  });
  databases.push(db, failedDb);
  const work = () => db.prepare("SELECT * FROM work WHERE id=1").get()!;
  async function waitFor(accept: () => boolean, message: string) {
    const deadline = Date.now() + 3_000;
    while (!accept()) {
      if (Date.now() > deadline) throw new Error(message);
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
  }
  return {
    rpc,
    mid,
    work,
    requests,
    failedDb,
    serverUrl,
    tick: (now: number) => send({ control: "summary-tick", now }),
    request: async (index: number) => {
      await waitFor(
        () => requests.length > index,
        `Missing summary request ${index}`,
      );
      return requests[index];
    },
    async answer(index: number) {
      const request = requests[index];
      request.response.writeHead(200, { "Content-Type": "application/json" });
      request.response.end(
        JSON.stringify({
          changes: [],
          model_info: { engine: "mock", model: "mock", revision: "test" },
        }),
      );
      await waitFor(
        () => work().state !== "running",
        "Summary response did not commit",
      );
      assert.equal(work().state, "idle");
    },
    async edit(text: string) {
      const detail = await rpc("getMeeting", mid);
      const segment = detail.segments[0];
      await rpc("editSegment", mid, segment.id, segment.revision, text);
    },
  };
}

test("worker normalizes invalid persisted intervals without changing server settings", async (t) => {
  const f = await fixture(t, 601);
  const state = await f.rpc("getState");
  assert.equal(state.settings.summary_interval_seconds, 30);
  assert.equal(state.settings.server_url, f.serverUrl);
  assert.equal(state.settings.has_api_key, true);
});

test("real scheduler applies lengthened and shortened intervals from request start without fencing in-flight work", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.rpc("getState")).settings.summary_interval_seconds, 30);
  await f.tick(0);
  await f.request(0);
  assert.equal(
    f.work().state,
    "running",
    "the first summary runs immediately even at time zero",
  );
  const generation = f.work().generation;
  const failedWork = f.failedDb.prepare("SELECT * FROM work").get();
  const failedUnit = f.failedDb
    .prepare("SELECT state,attempts,error FROM units")
    .get();
  const settings = await f.rpc("updateSettings", {
    summaryIntervalSeconds: 600,
  });
  assert.equal(settings.summary_interval_seconds, 600);
  assert.equal(settings.server_url, f.serverUrl);
  assert.equal(settings.has_api_key, true);
  assert.equal(f.work().generation, generation);
  assert.equal(f.work().state, "running");
  assert.deepEqual(f.failedDb.prepare("SELECT * FROM work").get(), failedWork);
  assert.deepEqual(
    f.failedDb.prepare("SELECT state,attempts,error FROM units").get(),
    failedUnit,
  );
  await assert.rejects(
    f.rpc("updateSettings", { summaryIntervalSeconds: 9 }),
    /10~600/,
  );
  assert.equal(
    (await f.rpc("getState")).settings.summary_interval_seconds,
    600,
  );
  await f.answer(0);
  assert.equal((await f.rpc("getMeeting", f.mid)).meeting.summary_revision, 1);
  await f.edit("월요일에 배포합니다.");
  await f.tick(30_000);
  assert.equal(
    f.work().state,
    "idle",
    "lengthening must delay an already waiting automatic update",
  );
  await f.tick(599_999);
  assert.equal(f.work().state, "idle");
  await f.tick(600_000);
  await f.request(1);
  const secondGeneration = f.work().generation;
  await f.rpc("updateSettings", { summaryIntervalSeconds: 10 });
  assert.equal(f.work().generation, secondGeneration);
  await f.tick(605_000);
  await f.answer(1);
  await f.edit("화요일에 배포합니다.");
  await f.tick(609_999);
  assert.equal(f.work().state, "idle");
  await f.tick(610_000);
  await f.request(2);
  assert.equal(
    f.requests.length,
    3,
    "ten seconds is measured from request start, not response completion",
  );
  await f.answer(2);
  await f.rpc("updateSettings", { summaryIntervalSeconds: 600 });
  await f.edit("수요일에 배포합니다.");
  await f.rpc("requestSummary", f.mid, false);
  await f.tick(610_000);
  assert.equal(
    (await f.request(3)).body.mode,
    "live",
    "manual refresh bypasses the automatic interval",
  );
  await f.answer(3);
  await f.rpc("requestSummary", f.mid, true);
  await f.tick(610_000);
  assert.equal(
    (await f.request(4)).body.mode,
    "final",
    "finalization also bypasses the interval",
  );
  await f.answer(4);
  assert.equal(
    (await f.rpc("getMeeting", f.mid)).meeting.minutes_state,
    "review_ready",
  );
});
