import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { once } from "node:events";
import { MODEL_CATALOG } from "../src/inference/manifest.ts";
import { MeetingStore } from "../src/core/store.ts";
import { DatabaseSync } from "node:sqlite";

async function client(t: TestContext, serverUrl = "", prepare?: (meetings: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "meetive-capture-worker-"));
  prepare?.(join(root, "meetings"));
  const worker = new Worker(new URL("../src/core/worker.ts", import.meta.url), {
    execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root, storageDirectory: join(root, "meetings"), storageRoots: [],
      nativeDirectory: join(root, "native"), serverUrl, apiKey: "test-key", lastSttMode: "server",
    },
  });
  let sequence = 0;
  const pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout>}>();
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolveReady, reject) => { readyResolve = resolveReady; readyReject = reject; });
  const deadline = setTimeout(() => readyReject(new Error("Worker startup timed out")), 10_000);
  worker.on("error", value => {
    const error = value instanceof Error ? value : new Error(String(value));
    readyReject(error);
    for (const item of pending.values()) { clearTimeout(item.timeout); item.reject(error); }
    pending.clear();
  });
  const partials: string[] = [];
  const notices: string[] = [];
  worker.on("message", message => {
    if (message.event?.type === "status") notices.push(message.event.message);
    if (message.event?.type === "partial") partials.push(message.event.text);
    if (message.ready) { clearTimeout(deadline); readyResolve(); return; }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timeout);
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.result);
  });
  const rpc = (method: string, ...args: unknown[]) => new Promise<any>((resolveCall, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timed out: ${method}`)); }, 10_000);
    pending.set(id, {resolve: resolveCall, reject, timeout});
    worker.postMessage({id, method, args});
  });
  t.after(async () => {
    clearTimeout(deadline);
    try { await rpc("shutdown"); } finally {
      await worker.terminate();
      for (const item of pending.values()) clearTimeout(item.timeout);
      assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-capture-worker-"));
      rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    }
  });
  await ready;
  return {rpc, partials, notices};
}
const create = (title: string, mode = "local") => ({title, stt_mode: mode, auto_summary: false, glossary: []});

test("worker pause releases capture, fences stale PCM, and supports resume then finish", async t => {
  const {rpc} = await client(t);
  const initial = await rpc("createMeeting", create("pause lifecycle"));
  const mid = initial.meeting.id;
  const {stream_id: first} = await rpc("startCapture", mid);
  // The final short frame is awaited before pause, exactly as the recorder bridge does.
  await rpc("appendPcm", first, Buffer.alloc(16_000, 31));
  await rpc("appendPcm", first, Buffer.alloc(26, 11));
  await rpc("pauseCapture", first);
  let state = await rpc("getState");
  assert.equal(state.active_stream_id, null);
  assert.equal(state.active_meeting_id, null);
  assert.equal(state.meetings[0].capture_state, "paused");
  assert.equal(state.meetings[0].total_samples, 8_013);
  await assert.rejects(rpc("appendPcm", first, Buffer.alloc(16_000)), /활성 녹음/);
  const {stream_id: second} = await rpc("startCapture", mid);
  assert.notEqual(second, first);
  await rpc("pauseCapture", first);
  await rpc("stopCapture", first);
  assert.equal((await rpc("getState")).active_stream_id, second);
  await assert.rejects(rpc("detachMeeting", mid), /중지/);
  await assert.rejects(rpc("finishCapture", mid), /중지/);
  await rpc("appendPcm", second, Buffer.alloc(16_000));
  await rpc("pauseCapture", second);
  await rpc("finishCapture", mid);
  await rpc("finishCapture", mid);
  const final = await rpc("getMeeting", mid);
  assert.equal(final.meeting.capture_state, "stopped");
  assert.equal(final.meeting.total_samples, 16_013);
  assert.equal(final.pauses.length, 2);
  assert.ok(final.pauses.every((pause: {end_ms: number | null}) => pause.end_ms !== null));
  assert.deepEqual(final.gaps, []);
  state = await rpc("getState");
  assert.ok(state.settings.hardware.logical_cores > 0);
  assert.ok(state.settings.hardware.memory_gib > 0);
  assert.deepEqual(state.settings.model_status.profiles.map((profile: {id: string}) => profile.id), MODEL_CATALOG.map((model) => model.id));
});

test("worker imports attached audio exclusively from live capture and cancels cleanly", async t => {
  const {rpc} = await client(t);
  const target = (await rpc("createMeeting", create("attached file"))).meeting.id;
  const other = (await rpc("createMeeting", create("other"))).meeting.id;
  const {stream_id} = await rpc("startImport", target);
  let state = await rpc("getState");
  assert.equal(state.importing_meeting_id, target);
  assert.equal(state.active_stream_id, null);
  await assert.rejects(rpc("startCapture", other), /첨부하는 중/);
  await assert.rejects(rpc("startImport", other), /첨부하는 중/);
  await assert.rejects(rpc("detachMeeting", target), /첨부/);
  await assert.rejects(rpc("importPcm", "stale-stream", Buffer.alloc(16_000)), /첨부/);
  await rpc("importPcm", stream_id, Buffer.alloc(960_000, 7));
  await rpc("importPcm", stream_id, Buffer.alloc(32_000, 7));
  await rpc("finishImport", stream_id);
  const done = await rpc("getMeeting", target);
  assert.equal(done.meeting.capture_state, "stopped");
  assert.equal(done.meeting.total_samples, 496_000);
  assert.ok(done.meeting.pending_units > 0);
  assert.equal((await rpc("getState")).importing_meeting_id, null);

  const live = await rpc("startCapture", other);
  await assert.rejects(rpc("startImport", other), /녹음 중/);
  await rpc("stopCapture", live.stream_id);

  const third = (await rpc("createMeeting", create("cancelled"))).meeting.id;
  const cancelled = await rpc("startImport", third);
  await rpc("importPcm", cancelled.stream_id, Buffer.alloc(16_000, 7));
  await rpc("cancelImport", cancelled.stream_id);
  await rpc("cancelImport", cancelled.stream_id);
  state = await rpc("getState");
  assert.equal(state.importing_meeting_id, null);
  const untouched = await rpc("getMeeting", third);
  assert.equal(untouched.meeting.capture_state, "ready");
  assert.equal(untouched.meeting.total_samples, 0);
  // A rejected block aborts the import so no half-open stream remains.
  const broken = await rpc("startImport", third);
  await assert.rejects(rpc("importPcm", broken.stream_id, Buffer.alloc(3)), /오디오 데이터/);
  assert.equal((await rpc("getState")).importing_meeting_id, null);
  assert.equal((await rpc("getMeeting", third)).meeting.total_samples, 0);
});

test("detaching cancels only the target inference and reattachment recovers queued audio", async t => {
  const server = new WebSocketServer({port: 0, host: "127.0.0.1"});
  await once(server, "listening");
  let resolveSubmitted!: () => void;
  const submitted = new Promise<void>(resolveSubmit => { resolveSubmitted = resolveSubmit; });
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolveClose => { resolveClosed = resolveClose; });
  server.on("connection", socket => {
    socket.once("close", resolveClosed);
    socket.on("message", (data, binary) => {
      if (!binary && JSON.parse(data.toString()).type === "end") resolveSubmitted();
      // Hold inference open until cancellation; no synthetic successful result is returned.
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const {rpc} = await client(t, `http://127.0.0.1:${address.port}`);
  const target = await rpc("createMeeting", create("in-flight cancellation", "server"));
  const unrelated = await rpc("createMeeting", create("unrelated"));
  const {stream_id} = await rpc("startCapture", target.meeting.id);
  await rpc("appendPcm", stream_id, Buffer.alloc(16_000, 29));
  await rpc("pauseCapture", stream_id);
  await Promise.race([submitted, new Promise((_, reject) => setTimeout(() => reject(new Error("Inference never started")), 8_000).unref())]);
  const unrelatedDirectory = await rpc("detachMeeting", unrelated.meeting.id);
  assert.ok(unrelatedDirectory, "an unrelated in-flight request must not block deletion");
  const directory = await rpc("detachMeeting", target.meeting.id);
  await closed;
  assert.equal((await rpc("getState")).meetings.length, 0);
  await assert.rejects(rpc("getMeeting", target.meeting.id), /찾을 수/);
  // Simulate a failed native trash operation: data is still on disk, so reopen it.
  await rpc("updateSettings", {serverUrl: ""});
  const restoredId = await rpc("reattachMeeting", directory);
  assert.equal(restoredId, target.meeting.id);
  const restored = await rpc("getMeeting", restoredId);
  assert.equal(restored.meeting.capture_state, "paused");
  assert.equal(restored.meeting.total_samples, 8_000);
  assert.equal(restored.meeting.pending_units, 1);
  assert.equal(restored.segments.length, 0);
  assert.deepEqual(restored.gaps, []);
  await assert.rejects(rpc("reattachMeeting", directory), /경로/);
});

for (const mode of ["both", "audio-down", "realtime-only", "realtime-disconnected", "legacy"]) {
  test(`server capture routes one final result through Meetive (${mode})`, async t => {
    const http = createServer((request, response) => {
      assert.equal(request.url, "/v1/capabilities");
      assert.equal(request.headers.authorization, "Bearer test-key");
      response.end(JSON.stringify({
        protocol_version: 1,
        ...(mode === "legacy" ? {} : {stt_audio: mode !== "realtime-only", stt_realtime: true}),
      }));
    });
    const sockets = new WebSocketServer({server: http});
    let live = 0, final = 0;
    sockets.on("connection", (socket, req) => {
      assert.equal(req.headers.authorization, "Bearer test-key");
      if (req.url === "/v1/stt/live") {
        live++;
        let samples = 0;
        socket.on("message", (bytes, binary) => {
          if (binary) {
            samples += (bytes as Buffer).length / 2;
            socket.send(JSON.stringify({type: "partial", text: "임시 자막"}));
            if (mode === "realtime-disconnected") socket.close();
          } else {
            assert.equal(JSON.parse(bytes.toString()).type, "end");
            socket.send(JSON.stringify({
              type: "done", text: "실시간 완료", sample_count: samples,
              model_info: {model: "live", engine: "vllm/realtime", revision: "1"},
            }));
          }
        });
        return;
      }
      assert.equal(req.url, "/v1/stt");
      let start: any;
      socket.on("message", (bytes, binary) => {
        if (binary) return;
        const data = JSON.parse(bytes.toString());
        if (data.type === "start") { start = data; return; }
        assert.equal(start.purpose, "final");
        final++;
        if (mode === "audio-down") {
          assert.equal(req.headers["x-meetive-features"], "realtime-backup");
          socket.send(JSON.stringify({error: {code: "STT_UNAVAILABLE"}}));
          return;
        }
        socket.send(JSON.stringify({
          type: "result", job_id: start.job_id, attempt_generation: start.attempt_generation,
          segments: [{start_sample: 0, end_sample: 8000, text: "파일 완료", timing_precision_ms: 20}],
          model_info: {model: "audio", engine: "audio", revision: "1"},
        }));
      });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    t.after(() => {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      http.closeAllConnections();
      http.close();
    });
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const {rpc, partials} = await client(t, `http://127.0.0.1:${address.port}`);
    const mid = (await rpc("createMeeting", create("routing", "server"))).meeting.id;
    const {stream_id} = await rpc("startCapture", mid);
    await rpc("appendPcm", stream_id, Buffer.alloc(16000, 12));
    const deadline = Date.now() + 10000;
    if (mode !== "legacy") {
      while (!partials.includes("임시 자막") && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(partials.includes("임시 자막"));
      assert.equal((await rpc("getMeeting", mid)).segments.length, 0);
    }
    await rpc("stopCapture", stream_id);
    let detail = await rpc("getMeeting", mid);
    while (detail.meeting.pending_units && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      detail = await rpc("getMeeting", mid);
    }
    assert.equal(detail.meeting.pending_units, 0);
    assert.equal(detail.segments.length, 1);
    const usingLive = mode === "audio-down" || mode === "realtime-only";
    assert.equal(detail.segments[0].text, usingLive ? "실시간 완료" : "파일 완료");
    assert.equal(live, mode === "legacy" ? 0 : 1);
    assert.equal(final, mode === "realtime-only" ? 0 : 1);
  });
}

test("Realtime-only: split a PCM frame at the exact VAD boundary and keep each final once", async t => {
  const http = createServer((_request, response) => {
    response.end(JSON.stringify({protocol_version: 1, stt_realtime: true, stt_audio: false}));
  });
  const sockets = new WebSocketServer({server: http});
  const received: Buffer[] = [];
  sockets.on("connection", (socket, request) => {
    assert.equal(request.url, "/v1/stt/live");
    const frames: Buffer[] = [];
    socket.on("message", (data, binary) => {
      if (binary) return frames.push(data as Buffer);
      const pcm = Buffer.concat(frames);
      received.push(pcm);
      socket.send(JSON.stringify({
        type: "done", text: "구간" + received.length, sample_count: pcm.length / 2,
        model_info: {model: "live", engine: "vllm/realtime", revision: "1"},
      }));
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
  });
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const {rpc} = await client(t, `http://127.0.0.1:${address.port}`);
  const mid = (await rpc("createMeeting", create("boundaries", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  const pcm = Buffer.concat([Buffer.alloc(16000, 8), Buffer.alloc(25600), Buffer.alloc(6400, 5)]);
  for (let i = 0; i < pcm.length; i += 16000)
    await rpc("appendPcm", stream_id, pcm.subarray(i, i + 16000));
  await rpc("pauseCapture", stream_id);
  const deadline = Date.now() + 10000;
  let detail = await rpc("getMeeting", mid);
  while (detail.meeting.pending_units && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30));
    detail = await rpc("getMeeting", mid);
  }
  assert.deepEqual(received.map(bytes => bytes.length), [41600, 6400]);
  assert.deepEqual(Buffer.concat(received), pcm);
  assert.deepEqual(detail.segments.map((item: {text: string}) => item.text), ["구간1", "구간2"]);
  assert.equal(detail.segments[0].end_sample, 20800);
  assert.equal(detail.segments[1].start_sample, 20800);
});

for (const audio of [true, false]) {
  test(`commit-only Realtime model: ${audio ? "Audio preview takes over" : "Realtime-only sends no previews"}`, async t => {
    const http = createServer((_request, response) => {
      response.end(JSON.stringify({protocol_version: 1, stt_realtime: true, stt_audio: audio}));
    });
    const sockets = new WebSocketServer({server: http});
    const purposes: string[] = [];
    sockets.on("connection", (socket, req) => {
      // Like gpt-4o-transcribe with turn detection off: no text before commit.
      if (req.url === "/v1/stt/live") return;
      let start: any;
      socket.on("message", (bytes, binary) => {
        if (binary) return;
        const data = JSON.parse(bytes.toString());
        if (data.type === "start") { start = data; purposes.push(data.purpose); return; }
        socket.send(JSON.stringify({
          type: "result", job_id: start.job_id, attempt_generation: start.attempt_generation,
          segments: [{start_sample: start.owned_start_sample, end_sample: start.owned_end_sample,
                      text: "오디오 미리보기", timing_precision_ms: 20}],
          model_info: {model: "audio", engine: "audio", revision: "1"},
        }));
      });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    t.after(() => {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      http.closeAllConnections();
      http.close();
    });
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const {rpc, partials} = await client(t, `http://127.0.0.1:${address.port}`);
    const mid = (await rpc("createMeeting", create("commit-only", "server"))).meeting.id;
    const {stream_id} = await rpc("startCapture", mid);
    for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, Buffer.alloc(16000, 12));
    const deadline = Date.now() + 6000;
    while (!partials.includes("오디오 미리보기") && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(partials.includes("오디오 미리보기"), audio);
    assert.equal(purposes.includes("preview"), audio);
    await rpc("stopCapture", stream_id);
  });
}

test("a Realtime-only server that refuses previews gets no more for that recording", async t => {
  // The capabilities probe fails, so the desktop cannot know Audio is missing.
  const http = createServer((_request, response) => { response.statusCode = 503; response.end("{}"); });
  const sockets = new WebSocketServer({server: http});
  let previews = 0;
  sockets.on("connection", socket => {
    socket.on("message", (bytes, binary) => {
      if (binary) return;
      const data = JSON.parse(bytes.toString());
      if (data.type !== "start") return;
      if (data.purpose === "preview") previews++;
      socket.send(JSON.stringify({error: {code: "PREVIEW_UNAVAILABLE", retryable: false}}));
      socket.close(4400);
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
  });
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const {rpc} = await client(t, `http://127.0.0.1:${address.port}`);
  const mid = (await rpc("createMeeting", create("refused-preview", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 12; i++) {
    await rpc("appendPcm", stream_id, Buffer.alloc(16000, 12));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.equal(previews, 1);
  await rpc("stopCapture", stream_id);
});

function speech(on = true): Buffer {
  const pcm = Buffer.alloc(16_000);
  if (on) for (let i = 0; i < 8_000; i++) pcm.writeInt16LE(Math.round(6_000 * Math.sin(i / 9)), i * 2);
  return pcm;
}
async function sttServer(t: TestContext, reply: (start: any) => unknown, delay: number | ((start: any) => number) = 0) {
  const server = new WebSocketServer({port: 0, host: "127.0.0.1"});
  await once(server, "listening");
  server.on("connection", (socket, request) => {
    if (!request.url!.endsWith("/v1/stt")) { socket.close(1011); return; }
    let start: any;
    socket.on("message", (data, binary) => {
      if (binary) return;
      const message = JSON.parse(data.toString());
      if (message.type === "start") start = message;
      if (message.type === "end") setTimeout(() => socket.send(JSON.stringify(reply(start))), typeof delay === "number" ? delay : delay(start));
    });
  });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
const spoken = (start: any) => ({
  type: "result", job_id: start.job_id, attempt_generation: start.attempt_generation,
  segments: [{start_sample: start.owned_start_sample, end_sample: start.owned_end_sample, text: "발언", timing_precision_ms: 1000}],
  model_info: {engine: "test", model: "test", revision: "test"},
});
async function until(check: () => Promise<boolean>) {
  for (const limit = Date.now() + 60_000; Date.now() < limit;) {
    if (await check()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  assert.fail("condition was not reached");
}

/** A paused meeting whose stored audio was cut short, with a long queue inside the lost part. */
function damagedMeeting(meetings: string) {
  // Sorts first, so it is claimed before meetings created later.
  const directory = join(meetings, "00000000-damaged");
  const store = new MeetingStore(directory, {title: "damaged", stt_mode: "server", auto_summary: false, glossary: []});
  const stream = store.start();
  for (let i = 0; i < 12; i++) store.append(stream, speech(i % 6 < 4));
  store.pause(stream);
  const insert = store.db.prepare("INSERT INTO units(id,stream_id,start_sample,end_sample) VALUES(?,?,?,?)");
  store.db.exec("BEGIN");
  for (let i = 0; i < 300; i++) insert.run(`lost-${i}`, stream, 80_000 + i * 10, 80_010 + i * 10);
  store.db.exec("COMMIT");
  store.close();
  const file = join(directory, "audio", readdirSync(join(directory, "audio"))[0]);
  truncateSync(file, Math.floor(statSync(file).size / 3));
}

test("a damaged recording neither blocks other meetings nor cancels their previews", async t => {
  // Slower than the 250 ms tick that cancels a preview when stored speech is waiting.
  const url = await sttServer(t, spoken, 700);
  const {rpc, notices, partials} = await client(t, url, damagedMeeting);
  const healthy = (await rpc("createMeeting", create("healthy", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", healthy);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech());
  await until(async () => partials.includes("발언"));
  await rpc("stopCapture", stream_id);
  const find = async (title: string) => (await rpc("getState")).meetings.find((m: {title: string}) => m.title === title);
  await until(async () => (await find("healthy")).pending_units === 0);
  assert.equal((await find("healthy")).error, null);
  await until(async () => (await find("damaged")).transcription_state === "error");
  assert.match((await find("damaged")).error, /녹음 파일을 읽지 못해 \d+:\d\d~\d+:\d\d 구간/);
  // Failed units stay queued on that meeting; a new recording still gets previews.
  partials.length = 0;
  const live = (await rpc("createMeeting", create("live", "server"))).meeting.id;
  const recording = await rpc("startCapture", live);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", recording.stream_id, speech());
  await until(async () => partials.includes("발언"));
  await rpc("stopCapture", recording.stream_id);
  assert.deepEqual(notices, []);
});

test("speech recorded after the damage in the same meeting is recognized", async t => {
  const url = await sttServer(t, spoken, 700);
  const {rpc} = await client(t, url, damagedMeeting);
  const mid = (await rpc("getState")).meetings[0].id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 10; i++) await rpc("appendPcm", stream_id, speech(i < 5));
  await until(async () => (await rpc("getMeeting", mid)).segments.some((s: {stream_id: string}) => s.stream_id === stream_id));
  await rpc("stopCapture", stream_id);
});

test("a meeting with a broken database is reported once and skipped", async t => {
  const url = await sttServer(t, start => ({...spoken(start), segments: []}));
  let broken = "";
  const {rpc, notices} = await client(t, url, meetings => {
    broken = join(meetings, "00000000-broken");
    new MeetingStore(broken, {title: "broken", stt_mode: "server", auto_summary: false, glossary: []}).close();
  });
  const rename = (directory: string, from: string, to: string) => {
    const db = new DatabaseSync(join(directory, "meeting.sqlite"));
    try { db.exec(`PRAGMA busy_timeout=5000; ALTER TABLE ${from} RENAME TO ${to}`); } finally { db.close(); }
  };
  const mid = (await rpc("createMeeting", create("healthy", "server"))).meeting.id;
  // Both the speech and the summary loop reach the broken meeting first.
  rename(broken, "work", "work_gone");
  try {
    const {stream_id} = await rpc("startCapture", mid);
    for (let i = 0; i < 4; i++) await rpc("appendPcm", stream_id, speech(false));
    await rpc("stopCapture", stream_id);
    await until(async () => (await rpc("getMeeting", mid)).meeting.pending_units === 0);
    await rpc("requestSummary", mid, true, false);
    await until(async () => (await rpc("getMeeting", mid)).meeting.minutes_state === "review_ready");
    await new Promise(resolveWait => setTimeout(resolveWait, 1_500));
    assert.equal(notices.length, 1, notices.join("\n"));
    assert.match(notices[0], /회의를 처리하지 못했습니다/);
  } finally {
    rename(broken, "work_gone", "work");
  }
});

test("a meeting that cannot be updated does not cancel previews of another", async t => {
  const url = await sttServer(t, spoken, 700);
  const {rpc, partials, notices} = await client(t, url, meetings => {
    const store = new MeetingStore(join(meetings, "00000000-readonly"), {title: "readonly", stt_mode: "server", auto_summary: false, glossary: []});
    const stream = store.start();
    for (let i = 0; i < 4; i++) store.append(stream, speech());
    store.stop(stream);
    store.db.exec("CREATE TRIGGER full BEFORE UPDATE OF state ON units BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    store.close();
  });
  const mid = (await rpc("createMeeting", create("live", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech());
  await until(async () => partials.includes("발언"));
  await rpc("stopCapture", stream_id);
  assert.equal(notices.length, 1, notices.join("\n"));
});

test("a database failure while recording does not flood notices", async t => {
  const url = await sttServer(t, spoken);
  let meetings = "";
  const {rpc, notices} = await client(t, url, directory => { meetings = directory; });
  const mid = (await rpc("createMeeting", create("live", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech());
  const db = new DatabaseSync(join(meetings, readdirSync(meetings)[0], "meeting.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; ALTER TABLE work RENAME TO work_gone");
    await new Promise(resolveWait => setTimeout(resolveWait, 3_000));
    db.exec("ALTER TABLE work_gone RENAME TO work");
  } finally { db.close(); }
  assert.equal(notices.length, 1, notices.join("\n"));
  await rpc("stopCapture", stream_id);
});

test("finished speech still cancels a slow preview after a brief storage failure", async t => {
  let slow = false, slowPreviews = 0;
  const url = await sttServer(t, spoken, start => {
    if (!slow || start.purpose !== "preview") return 0;
    slowPreviews++;
    return 30_000;
  });
  let meetings = "";
  const {rpc, notices} = await client(t, url, directory => { meetings = directory; });
  const mid = (await rpc("createMeeting", create("live", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech());
  const db = new DatabaseSync(join(meetings, readdirSync(meetings)[0], "meeting.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; ALTER TABLE chunks RENAME TO chunks_gone");
    await until(async () => notices.length === 1);
    slow = true;
    db.exec("ALTER TABLE chunks_gone RENAME TO chunks");
  } finally { db.close(); }
  await until(async () => slowPreviews === 1);
  const started = Date.now();
  for (let i = 0; i < 5; i++) await rpc("appendPcm", stream_id, speech(false));
  await until(async () => (await rpc("getMeeting", mid)).segments.length > 0);
  assert.ok(Date.now() - started < 20_000, "the final result waited for the preview");
  await rpc("stopCapture", stream_id);
});

test("a rejected speech result is not reported as a summary problem", async t => {
  const url = await sttServer(t, () => ({error: {code: "INVALID_MODEL_OUTPUT", message: "x", retryable: true}}));
  const {rpc} = await client(t, url);
  const mid = (await rpc("createMeeting", create("speech error", "server"))).meeting.id;
  const {stream_id} = await rpc("startCapture", mid);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech(i < 4));
  await rpc("stopCapture", stream_id);
  let error: string | null = null;
  await until(async () => !!(error = (await rpc("getMeeting", mid)).meeting.error));
  assert.match(error!, /음성 인식 결과/);
  assert.doesNotMatch(error!, /요약/);
});

test("the app state follows attached files from waiting to the last recognized part", async t => {
  const url = await sttServer(t, spoken, 150);
  const {rpc} = await client(t, url);
  const ids: string[] = [];
  for (const title of ["first", "second"]) {
    const mid = (await rpc("createMeeting", create(title, "server"))).meeting.id;
    ids.push(mid);
    const {stream_id} = await rpc("startImport", mid);
    // Four seconds of speech with a one second pause each, so there are several parts.
    for (let i = 0; i < 6; i++)
      await rpc("importPcm", stream_id, Buffer.concat([...Array(8).fill(speech()), speech(false), speech(false)]));
    assert.equal((await rpc("getState")).processing[mid], undefined, "the attachment itself is shown by the window");
    await rpc("finishImport", stream_id);
  }
  const total = 30 * 16_000;
  const seen = new Map<string, number[]>(ids.map(mid => [mid, []]));
  let waitedForOther = false;
  await until(async () => {
    const {processing} = await rpc("getState");
    for (const mid of ids) {
      const speechWork = processing[mid]?.speech;
      if (!speechWork) continue;
      assert.equal(speechWork.total_samples, total);
      if (speechWork.state === "running") assert.ok(Math.abs(Date.now() - speechWork.started_at) < 60_000);
      seen.get(mid)!.push(speechWork.done_samples);
    }
    if (processing[ids[0]!]?.speech?.state === "running" && processing[ids[1]!]?.speech?.state === "waiting") waitedForOther = true;
    return !Object.keys(processing).length;
  });
  assert.ok(waitedForOther);
  for (const values of seen.values()) {
    assert.ok(new Set(values).size >= 3, `progress moved: ${values}`);
    assert.deepEqual(values, values.toSorted((a, b) => a - b), "progress never goes back");
  }
  for (const mid of ids) assert.equal((await rpc("getMeeting", mid)).meeting.pending_units, 0);
});

/** Finished meetings with many waiting parts, in folders whose names contradict their age. */
function backlog(meetings: string, folders: string[]) {
  return folders.map((folder, index) => {
    const store = new MeetingStore(join(meetings, folder), {title: folder, stt_mode: "server", auto_summary: false, glossary: []});
    const sid = store.startImport();
    for (let i = 0; i < 10; i++) store.appendImport(sid, Buffer.concat([speech(), speech(), speech(false), speech(false)]));
    store.finishImport(sid);
    store.setMeta("meeting", {...store.getMeta<object>("meeting"), created_at: `2026-01-0${index + 1}T00:00:00.000Z`});
    const {id, pending_units: parts} = store.meeting;
    store.close();
    return {id, sid, parts};
  });
}

test("stored speech is served oldest meeting first, but the open meeting goes ahead", async t => {
  const served: string[] = [];
  const url = await sttServer(t, start => { served.push(start.stream_id); return spoken(start); }, 100);
  let old: {id: string; sid: string; parts: number}[] = [];
  const {rpc} = await client(t, url, meetings => { old = backlog(meetings, ["zz-oldest", "aa-newer"]); });
  await until(async () => served.length >= 2);
  assert.ok(served.every(sid => sid === old[0]!.sid), "age decides, not the folder name");

  // A file attached to a new meeting while the backlog is running.
  const mid = (await rpc("createMeeting", create("attached now", "server"))).meeting.id;
  await rpc("viewMeeting", mid);
  const {stream_id} = await rpc("startImport", mid);
  for (let i = 0; i < 4; i++) await rpc("importPcm", stream_id, Buffer.concat([speech(), speech(), speech(false), speech(false)]));
  await rpc("finishImport", stream_id);
  const before = served.length;
  await until(async () => (await rpc("getMeeting", mid)).meeting.pending_units === 0);
  const after = served.slice(before);
  assert.ok(after.filter(sid => sid !== stream_id).length <= 2, `only the running request comes first: ${after.length}`);

  // Leaving the page returns to the oldest one; opening another moves that one up.
  await rpc("viewMeeting", null);
  await until(async () => served.at(-1) === old[0]!.sid);
  await rpc("viewMeeting", old[1]!.id);
  await until(async () => served.at(-1) === old[1]!.sid);
  assert.ok(served.filter(sid => sid === old[0]!.sid).length < old[0]!.parts, "the oldest was still waiting");
  await until(async () => !Object.keys((await rpc("getState")).processing).length);
  for (const {sid, parts} of old) assert.equal(served.filter(value => value === sid).length, parts, "every part exactly once");
});

test("one unreadable meeting does not hide the others, not even while it is recorded or attached", async t => {
  const {rpc} = await client(t);
  const broken = (await rpc("createMeeting", create("broken"))).meeting.id;
  const fine = (await rpc("createMeeting", create("fine"))).meeting.id;
  await rpc("getState");
  const directory = await rpc("getMeetingDirectory", broken);
  const rename = (from: string, to: string) => {
    const db = new DatabaseSync(join(directory, "meeting.sqlite"));
    try { db.exec(`PRAGMA busy_timeout=5000; ALTER TABLE ${from} RENAME TO ${to}`); } finally { db.close(); }
  };
  const whileBroken = async () => {
    rename("work", "work_gone");
    const state = await rpc("getState").finally(() => rename("work_gone", "work"));
    assert.deepEqual(new Set(state.meetings.map((meeting: {id: string}) => meeting.id)), new Set([broken, fine]));
    assert.match(state.meetings.find((meeting: {id: string}) => meeting.id === broken).error, /읽지 못했습니다/);
    assert.equal(state.meetings.find((meeting: {id: string}) => meeting.id === fine).error, null);
    return state;
  };
  await whileBroken();
  const attached = await rpc("startImport", broken);
  assert.equal((await whileBroken()).importing_meeting_id, broken);
  await rpc("cancelImport", attached.stream_id);
  const recorded = await rpc("startCapture", broken);
  const state = await whileBroken();
  assert.equal(state.active_meeting_id, broken);
  assert.equal(state.active_stream_id, recorded.stream_id);
  await rpc("stopCapture", recorded.stream_id);
});

test("cancelling stops the running request of that meeting only, and continuing finishes it", async t => {
  const served: string[] = [];
  let hold = true;
  const url = await sttServer(t, start => { served.push(start.stream_id); return spoken(start); }, start => hold && start.stream_id === target ? 1500 : 20);
  let old: {id: string; sid: string; parts: number}[] = [];
  let target = "";
  const {rpc, notices} = await client(t, url, meetings => { old = backlog(meetings, ["first", "second"]); target = old[0]!.sid; });
  const [first, second] = old as [typeof old[0], typeof old[0]];
  await until(async () => (await rpc("getState")).processing[first.id]?.speech?.state === "running");
  assert.equal(await rpc("cancelProcessing", first.id), true);
  assert.equal(await rpc("cancelProcessing", first.id), false);
  const state = await rpc("getState");
  assert.equal(state.processing[first.id], undefined);
  await until(async () => (await rpc("getMeeting", second.id)).meeting.pending_units === 0);
  await new Promise(resolveWait => setTimeout(resolveWait, 1600));
  let detail = await rpc("getMeeting", first.id);
  assert.equal(detail.meeting.speech_cancelled, true);
  assert.equal(detail.meeting.pending_units, first.parts);
  assert.equal(detail.meeting.error, null, "stopping is not a failure");
  assert.equal(detail.segments.length, 0, "the late answer is ignored");
  // Corrected settings give failed work another chance, but not cancelled work.
  await rpc("updateSettings", {apiKey: "other-key"});
  await new Promise(resolveWait => setTimeout(resolveWait, 600));
  assert.equal((await rpc("getState")).processing[first.id], undefined);
  hold = false;
  await rpc("retryMeeting", first.id);
  assert.ok((await rpc("getState")).processing[first.id]?.speech);
  await until(async () => (await rpc("getMeeting", first.id)).meeting.pending_units === 0);
  detail = await rpc("getMeeting", first.id);
  assert.equal(detail.segments.length, first.parts, "every part exactly once");
  assert.equal(detail.meeting.speech_cancelled, false);
  assert.deepEqual(notices, []);
});

test("a recording or an attachment is not stopped by cancelling the processing", async t => {
  const {rpc} = await client(t);
  const mid = (await rpc("createMeeting", create("live"))).meeting.id;
  assert.equal(await rpc("cancelProcessing", mid), false);
  const attached = await rpc("startImport", mid);
  await assert.rejects(rpc("cancelProcessing", mid), /첨부를 먼저 취소/);
  await rpc("cancelImport", attached.stream_id);
  const {stream_id} = await rpc("startCapture", mid);
  await assert.rejects(rpc("cancelProcessing", mid), /녹음 중/);
  await rpc("appendPcm", stream_id, speech());
  await rpc("stopCapture", stream_id);
});

test("retrying during a recording leaves the cancelled speech of the same meeting alone", async t => {
  const served: string[] = [];
  const url = await sttServer(t, start => { served.push(start.stream_id); return spoken(start); }, start => start.stream_id === earlier ? 60_000 : 20);
  let earlier = "";
  const {rpc} = await client(t, url);
  const mid = (await rpc("createMeeting", create("resumed", "server"))).meeting.id;
  earlier = (await rpc("startCapture", mid)).stream_id;
  for (let i = 0; i < 6; i++) await rpc("appendPcm", earlier, speech(i < 4));
  await rpc("pauseCapture", earlier);
  await until(async () => (await rpc("getState")).processing[mid]?.speech);
  assert.equal(await rpc("cancelProcessing", mid), true);
  const held = (await rpc("getMeeting", mid)).meeting.pending_units;
  const {stream_id} = await rpc("startCapture", mid);
  await rpc("retryMeeting", mid);
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, speech(i < 4));
  await rpc("stopCapture", stream_id);
  await until(async () => (await rpc("getMeeting", mid)).meeting.pending_units === held);
  const {meeting, segments} = await rpc("getMeeting", mid);
  assert.equal(meeting.speech_cancelled, true);
  assert.ok(segments.length && segments.every((segment: {stream_id: string}) => segment.stream_id === stream_id));
});
