// Explicit mock inference: verifies the real worker, TCP protocols, persistence,
// and revision handling. This is not a speech/LLM quality or GPU load test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testRoot = join(root, ".test-data", `worker-integration-${randomUUID()}`);
const dataDirectory = join(testRoot, "client");
const storageDirectory = join(dataDirectory, "Meetings");
const temporary = join(testRoot, "temporary");
mkdirSync(storageDirectory, { recursive: true });
mkdirSync(temporary, { recursive: true });
const python =
  process.env.MEETIVE_TEST_PYTHON ??
  join(
    root,
    "services",
    "server",
    ".venv",
    process.platform === "win32" ? "Scripts" : "bin",
    process.platform === "win32" ? "python.exe" : "python",
  );
if (!existsSync(python))
  throw new Error(
    'Create services/server/.venv and run its python -m pip install -e "services/server[test]" from the repository root, or set MEETIVE_TEST_PYTHON.',
  );
const key = "development-only-key-change-me";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const stages = [];
const begin = Date.now();
let server, client;
async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  await new Promise((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
async function waitFor(label, read, accept, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (accept(value)) return value;
    await sleep(100);
  }
  throw new Error(`Timed out: ${label}`);
}
function stage(name) {
  stages.push({ name, elapsed_ms: Date.now() - begin });
  console.log(`PASS ${name}`);
}
async function startWorker(serverUrl) {
  const worker = new Worker(join(testRoot, "worker.cjs"), {
    workerData: {
      dataDirectory,
      storageDirectory,
      storageRoots: [],
      nativeDirectory: join(root, "native", "resources"),
      serverUrl,
      apiKey: key,
      lastSttMode: "server",
    },
  });
  let sequence = 0;
  const pending = new Map();
  const events = [];
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const readyTimeout = setTimeout(
    () => readyReject(new Error("Worker did not become ready")),
    15000,
  );
  const fail = (error) => {
    readyReject(error);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`Worker exited (${code})`)));
  worker.on("message", (message) => {
    if (message.ready) {
      clearTimeout(readyTimeout);
      readyResolve();
      return;
    }
    if (message.event) {
      events.push(message.event.type);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  });
  const rpc = (method, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Worker RPC timed out: ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, method, args });
    });
  try {
    await ready;
  } catch (error) {
    await worker.terminate();
    throw error;
  } finally {
    clearTimeout(readyTimeout);
  }
  return {
    rpc,
    events,
    async close() {
      try {
        await rpc("shutdown");
      } finally {
        await worker.terminate();
      }
    },
  };
}

try {
  await build({
    entryPoints: [join(root, "src", "core", "worker.ts")],
    outfile: join(testRoot, "worker.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
  });
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  server = spawn(python, ["-m", "meeting_server.cli"], {
    cwd: join(root, "services", "server"),
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      MEETIVE_MOCK: "1",
      MEETIVE_ROLE: "all",
      MEETIVE_HOST: "127.0.0.1",
      MEETIVE_PORT: String(port),
      MEETIVE_API_KEYS: key,
      MEETIVE_API_KEYS_FILE: "",
      PYTHONPYCACHEPREFIX: join(testRoot, "python-cache"),
      TMP: temporary,
      TEMP: temporary,
    },
  });
  let serverFailure;
  server.once("error", (error) => {
    serverFailure = error;
  });
  const capabilities = await waitFor(
    "explicit mock server readiness",
    async () => {
      if (serverFailure) throw serverFailure;
      if (server.exitCode !== null)
        throw new Error(`Mock server exited (${server.exitCode})`);
      try {
        const response = await fetch(`${serverUrl}/v1/capabilities`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(1000),
        });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    },
    (value) => value?.stt_ready && value?.summary_ready,
  );
  assert.match(capabilities.stt_model, /mock/i);
  assert.match(capabilities.summary_model, /mock/i);
  assert.equal(capabilities.protocol_version, 1);
  stage("explicit mock server reachable over authenticated TCP");

  client = await startWorker(serverUrl);
  const initial = await client.rpc("createMeeting", {
    title: "가상 데이터 TCP 작업자 통합 시험",
    stt_mode: "server",
    auto_summary: false,
    glossary: [],
  });
  const meetingId = initial.meeting.id;
  const { stream_id } = await client.rpc("startCapture", meetingId);
  // Four half-second PCM frames exercise the durable queue and owning range.
  for (let frame = 0; frame < 4; frame++) {
    const pcm = Buffer.alloc(16000);
    for (let sample = 0; sample < 8000; sample++)
      pcm.writeInt16LE(
        Math.round(
          8000 *
            Math.sin((2 * Math.PI * 440 * (frame * 8000 + sample)) / 16000),
        ),
        sample * 2,
      );
    await client.rpc("appendPcm", stream_id, pcm);
  }
  await client.rpc("stopCapture", stream_id);
  const transcribed = await waitFor(
    "server STT queue",
    () => client.rpc("getMeeting", meetingId),
    (value) => value.meeting.pending_units === 0 && value.segments.length > 0,
  );
  assert.equal(transcribed.meeting.total_samples, 32000);
  assert.equal(transcribed.meeting.transcription_state, "complete");
  assert.equal(
    transcribed.items.length,
    0,
    "auto_summary=false must wait for an explicit request",
  );
  assert.ok(
    transcribed.segments.every(
      (segment) => segment.start_sample >= 0 && segment.end_sample <= 32000,
    ),
  );
  stage("durable recording queue to remote STT over WebSocket");
  const meetingDirectory = await client.rpc("getMeetingDirectory", meetingId);
  const database = new DatabaseSync(join(meetingDirectory, "meeting.sqlite"), {
    readOnly: true,
  });
  try {
    const archived = JSON.parse(
      database
        .prepare("SELECT result_json FROM units WHERE state='done' LIMIT 1")
        .get().result_json,
    );
    assert.equal(archived.model_info.engine, "mock");
    assert.ok(
      archived.raw_segments.length > 0,
      "the server's original utterance must be archived on the PC",
    );
    assert.ok(
      archived.raw_segments.every(
        (segment) => segment.start_sample >= 0 && segment.end_sample <= 32000,
      ),
    );
  } finally {
    database.close();
  }
  stage("raw server model output and metadata preserved in local SQLite");

  await client.rpc("requestSummary", meetingId, false);
  const summarized = await waitFor(
    "manual summary with auto summary off",
    () => client.rpc("getMeeting", meetingId),
    (value) =>
      value.meeting.summary_state === "current" && value.items.length > 0,
  );
  const firstItem = summarized.items[0];
  const evidence = firstItem.evidence[0];
  const source = summarized.segments.find(
    (segment) => segment.id === evidence.segment_id,
  );
  assert.ok(source);
  stage("manual summary over HTTP while auto summary is off");

  const editedText =
    "통합 시험에서 수정한 가상 발언입니다. 다음 회의는 화요일입니다.";
  await client.rpc(
    "editSegment",
    meetingId,
    source.id,
    source.revision,
    editedText,
  );
  const stale = await client.rpc("getMeeting", meetingId);
  assert.equal(stale.meeting.summary_state, "stale");
  assert.equal(
    stale.items.find((item) => item.id === firstItem.id).needs_review,
    true,
  );
  await client.rpc("requestSummary", meetingId, false);
  const corrected = await waitFor(
    "historical evidence corrected over TCP",
    () => client.rpc("getMeeting", meetingId),
    (value) =>
      value.meeting.summary_state === "current" &&
      value.items.some(
        (item) =>
          item.id === firstItem.id &&
          item.revision > firstItem.revision &&
          !item.needs_review &&
          item.evidence.some(
            (ref) =>
              ref.segment_id === source.id &&
              ref.revision === source.revision + 1,
          ),
      ),
  );
  assert.equal(
    corrected.items.length,
    summarized.items.length,
    "mock update must preserve item identity instead of adding duplicates",
  );
  stage("source edit sends old and current evidence and updates the same item");

  await client.rpc("requestSummary", meetingId, true);
  const final = await waitFor(
    "final summary coverage",
    () => client.rpc("getMeeting", meetingId),
    (value) => value.meeting.minutes_state === "review_ready",
  );
  await assert.rejects(
    client.rpc(
      "approveMeeting",
      meetingId,
      final.meeting.summary_revision - 1,
      false,
    ),
  );
  await client.rpc(
    "approveMeeting",
    meetingId,
    final.meeting.summary_revision,
    false,
  );
  const approved = await client.rpc("getMeeting", meetingId);
  assert.equal(approved.meeting.minutes_state, "approved");
  const snapshot = approved.snapshots.find(
    (value) => value.kind === "final" && value.approved_at,
  );
  assert.ok(snapshot);
  assert.equal(
    snapshot.transcript_revision,
    approved.meeting.transcript_revision,
  );
  const audioHash = digest(
    await client.rpc("getAudioClip", meetingId, source.id),
  );
  stage("final snapshot coverage and revision-fenced approval");

  await client.close();
  client = null;
  client = await startWorker(serverUrl);
  const restored = await client.rpc("getMeeting", meetingId);
  assert.equal(restored.meeting.minutes_state, "approved");
  assert.equal(
    restored.meeting.summary_revision,
    approved.meeting.summary_revision,
  );
  assert.equal(
    restored.segments.find((segment) => segment.id === source.id).text,
    editedText,
  );
  assert.equal(
    restored.segments.find((segment) => segment.id === source.id).revision,
    source.revision + 1,
  );
  assert.deepEqual(
    restored.snapshots.find((value) => value.id === snapshot.id),
    snapshot,
  );
  assert.equal(
    digest(await client.rpc("getAudioClip", meetingId, source.id)),
    audioHash,
  );
  assert.ok(
    (await client.rpc("getState")).meetings.some(
      (meeting) => meeting.id === meetingId,
    ),
  );
  stage(
    "worker restart preserves approved snapshot, edited text and original audio",
  );
  const report = {
    passed: true,
    mock: true,
    scope:
      "Real worker and TCP protocol integration; synthetic fixtures only, not model quality",
    stages,
    segments: restored.segments.length,
    items: restored.items.length,
    total_samples: restored.meeting.total_samples,
    elapsed_ms: Date.now() - begin,
  };
  writeFileSync(join(testRoot, "report.json"), JSON.stringify(report, null, 2));
  console.log(
    `Mock worker integration passed. Report: ${join(testRoot, "report.json")}`,
  );
} finally {
  try {
    if (client) await client.close();
  } finally {
    if (server && server.exitCode === null) {
      server.kill();
      await Promise.race([
        new Promise((resolve) => server.once("exit", resolve)),
        sleep(3000),
      ]);
    }
  }
}
