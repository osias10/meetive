import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { createServer } from "node:http";
import { once } from "node:events";

async function client(t: TestContext, workerOptions: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "meetive-whisper-worker-"));
  const worker = new Worker(new URL("../src/core/worker.ts", import.meta.url), {
    execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root, storageDirectory: join(root, "meetings"), storageRoots: [],
      nativeDirectory: join(root, "native"), serverUrl: "", apiKey: "", lastSttMode: "openai",
      ...workerOptions,
    },
  });
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolveReady) => { readyResolve = resolveReady; });
  worker.on("message", (message) => {
    if (message.ready) { readyResolve(); return; }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.result);
  });
  const rpc = (method: string, ...args: unknown[]) => new Promise<any>((resolveCall, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve: resolveCall, reject });
    worker.postMessage({ id, method, args });
  });
  t.after(async () => {
    try { await rpc("shutdown"); } finally {
      await worker.terminate();
      assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-whisper-worker-"));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await ready;
  return { rpc };
}

async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean, message: string) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((wait) => setTimeout(wait, 25));
  }
}

test("worker transcribes openai-mode meetings through the configured Whisper server only", async (t) => {
  const requests: { url: string; auth: string | undefined; form: FormData }[] = [];
  let status = 200;
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", async () => {
      const form = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": incoming.headers["content-type"] ?? "" },
      }).formData();
      requests.push({ url: incoming.url!, auth: incoming.headers.authorization, form });
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(status === 200
        ? { text: "원격 인식 결과", segments: [{ start: 0.1, end: 1.5, text: " 원격 인식 결과" }] }
        : { error: { message: "Invalid API key" } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const { rpc } = await client(t, { whisperUrl: "", whisperModel: "large-v3-turbo" });
  let state = await rpc("getState");
  assert.equal(state.settings.last_stt_mode, "openai");
  assert.equal(state.settings.whisper_url, "");
  assert.equal(state.settings.whisper_model, "large-v3-turbo");
  assert.equal(state.settings.has_whisper_api_key, false);
  await assert.rejects(
    rpc("createMeeting", { title: "x", stt_mode: "cloud", auto_summary: false, glossary: [] }),
    /회의 정보/,
  );
  const created = await rpc("createMeeting", {
    title: "원격 Whisper 회의", stt_mode: "openai", auto_summary: false, glossary: ["Meetive"],
  });
  const mid = created.meeting.id;
  assert.equal(created.meeting.stt_mode, "openai");
  const { stream_id } = await rpc("startImport", mid);
  await rpc("importPcm", stream_id, Buffer.alloc(64_000, 7));
  await rpc("finishImport", stream_id);

  // Without a Whisper URL the unit waits; neither the Meetive server nor the network is used.
  await new Promise((wait) => setTimeout(wait, 600));
  let detail = await rpc("getMeeting", mid);
  assert.equal(requests.length, 0);
  assert.ok(detail.meeting.pending_units > 0);
  assert.equal(detail.segments.length, 0);

  await rpc("updateSettings", { whisperUrl: url });
  detail = await waitFor(() => rpc("getMeeting", mid), (value: any) => value.segments.length > 0,
    "openai-mode unit was not transcribed");
  assert.equal(detail.segments[0].text, "원격 인식 결과");
  assert.equal(detail.segments[0].start_sample, 1_600);
  assert.equal(detail.segments[0].end_sample, 24_000);
  assert.equal(requests[0].url, "/v1/audio/transcriptions");
  assert.equal(requests[0].auth, undefined);
  assert.equal(requests[0].form.get("model"), "large-v3-turbo");
  assert.equal(requests[0].form.get("prompt"), "Meetive");
  state = await rpc("getState");
  assert.equal(state.settings.whisper_url, url);

  // A rejected key is a terminal, readable error rather than an endless retry loop.
  status = 401;
  const second = (await rpc("createMeeting", {
    title: "인증 실패", stt_mode: "openai", auto_summary: false, glossary: [],
  })).meeting.id;
  await rpc("updateSettings", { whisperApiKey: "wrong-key" });
  const imported = await rpc("startImport", second);
  await rpc("importPcm", imported.stream_id, Buffer.alloc(64_000, 7));
  await rpc("finishImport", imported.stream_id);
  detail = await waitFor(() => rpc("getMeeting", second), (value: any) => !!value.meeting.error,
    "auth failure was not reported");
  assert.match(detail.meeting.error, /키 오류/);
  assert.doesNotMatch(detail.meeting.error, /Invalid API key|wrong-key/);
  assert.equal(requests.at(-1)!.auth, "Bearer wrong-key");
  assert.equal((await rpc("getState")).settings.has_whisper_api_key, true);
});

test("live preview requests for openai meetings are off by default and opt-in", async (t) => {
  let requests = 0;
  const server = createServer((incoming, response) => {
    incoming.resume();
    incoming.on("end", () => {
      requests++;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ text: "미리보기", segments: [{ start: 0, end: 1, text: "미리보기" }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { rpc } = await client(t, { whisperUrl: url, whisperModel: "whisper-1" });
  assert.equal((await rpc("getState")).settings.whisper_preview, false);
  const mid = (await rpc("createMeeting", {
    title: "미리보기 꺼짐", stt_mode: "openai", auto_summary: false, glossary: [],
  })).meeting.id;
  const { stream_id } = await rpc("startCapture", mid);
  // 3 s of continuous speech: no unit boundary yet, so only a preview could be sent.
  for (let i = 0; i < 6; i++) await rpc("appendPcm", stream_id, Buffer.alloc(16_000, 7));
  await new Promise((wait) => setTimeout(wait, 1_200));
  assert.equal(requests, 0);

  await rpc("updateSettings", { whisperPreview: true });
  assert.equal((await rpc("getState")).settings.whisper_preview, true);
  await waitFor(async () => requests, (count) => count > 0, "preview was not requested after opt-in");
  await rpc("updateSettings", { whisperPreview: false });
  await rpc("stopCapture", stream_id);
});
