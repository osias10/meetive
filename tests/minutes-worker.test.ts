import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

async function client(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "meetive-minutes-worker-"));
  const worker = new Worker(new URL("../src/core/worker.ts", import.meta.url), {
    execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root,
      storageDirectory: join(root, "meetings"),
      storageRoots: [],
      nativeDirectory: join(root, "native"),
      serverUrl: "",
      apiKey: "",
      lastSttMode: "local",
    },
  });
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  const ready = new Promise<void>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", (message) => {
      if (message.ready) return resolve();
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error));
      else item.resolve(message.result);
    });
  });
  const rpc = (method: string, ...args: unknown[]) =>
    new Promise<any>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, method, args });
    });
  t.after(async () => {
    try {
      await rpc("shutdown");
    } finally {
      await worker.terminate();
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  });
  await ready;
  return { rpc, root };
}

test("worker copy content matches the Markdown export; print document and history are served", async (t) => {
  const { rpc, root } = await client(t);
  const created = await rpc("createMeeting", {
    title: `<script>x</script> 회의`,
    stt_mode: "local",
    auto_summary: false,
    glossary: [],
  });
  const mid = created.meeting.id;

  for (const kind of ["minutes", "transcript"] as const) {
    const destination = join(root, `${kind}.md`);
    await rpc("exportMeeting", mid, kind, destination);
    const copied = await rpc("copyContent", mid, kind);
    assert.equal(copied.text, readFileSync(destination, "utf8"));
    assert.match(copied.html, /&lt;script&gt;x&lt;\/script&gt; 회의/);
    assert.doesNotMatch(copied.html, /<script/);
  }
  await assert.rejects(rpc("copyContent", mid, "audio"), /복사 형식/);

  const plain = await rpc("minutesDocument", mid, false);
  assert.equal(plain.title, `<script>x</script> 회의`);
  assert.match(plain.html, /^<!doctype html>/);
  assert.doesNotMatch(plain.html, /<script/);
  assert.doesNotMatch(plain.html, /<h2>녹취록/);
  const withTranscript = await rpc("minutesDocument", mid, true);
  assert.match(withTranscript.html, /<h2>녹취록<\/h2>/);
  assert.doesNotMatch(plain.html, /흐름도/);
  const withFlow = await rpc("minutesDocument", mid, false, true);
  assert.match(withFlow.html, /<h2>흐름도<\/h2>/);
  assert.doesNotMatch(withFlow.html, /<script/);

  assert.deepEqual(await rpc("getMinutesHistory", mid), []);
  await assert.rejects(
    rpc("getMinutesVersion", mid, "nope"),
    /찾을 수 없습니다/,
  );
  await assert.rejects(
    rpc("getMinutesHistory", "missing"),
    /회의를 찾을 수 없습니다/,
  );
});
