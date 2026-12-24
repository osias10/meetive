import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { once } from "node:events";
import { MODEL_CATALOG } from "../src/inference/manifest.ts";

async function client(t: TestContext, serverUrl = "") {
  const root = mkdtempSync(join(tmpdir(), "meetive-capture-worker-"));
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
  worker.on("message", message => {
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
  return {rpc, partials};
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
