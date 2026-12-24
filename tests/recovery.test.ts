import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { MeetingStore } from "../src/core/store.ts";
import type { SttRequest } from "../src/shared/contracts.ts";

type Fault =
  | "rotation"
  | "before-commit"
  | "after-rename"
  | "partial-write"
  | "paused"
  | "partial-write-stop";
type ChildSignal = {
  stream: string;
  frames: number;
  fault: Fault;
  request?: SttRequest;
  error?: string;
};

// Keep the fixture generator identical in the parent and the separately killed writer.
function frame(index: number): Buffer {
  const pcm = Buffer.alloc(16_000);
  for (let sample = 0; sample < 8_000; sample++) {
    pcm.writeInt16LE(
      ((sample * 97 + index * 251) % 12_000) - 6_000,
      sample * 2,
    );
  }
  return pcm;
}

const childSource = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { MeetingStore } from ${JSON.stringify(new URL("../src/core/store.ts", import.meta.url).href)};
const frame = ${frame
  .toString()
  .replace(/: number/g, "")
  .replace(/: Buffer/g, "")};
const [directory, fault] = process.argv.slice(1);
const store = new MeetingStore(directory, {title: 'Crash recovery', stt_mode: 'local', auto_summary: false, glossary: []});
const stream = store.start();
const count = fault === 'rotation' ? 123 : 4;
for (let index = 0; index < count; index++) store.append(stream, frame(index));
const stdoutWrite = fs.writeSync;
function ready(extra = {}) {
  stdoutWrite(1, JSON.stringify({stream, frames: count, fault, ...extra}) + '\\n');
  // Do not run close(), finally, exit hooks, or an orderly SQLite checkpoint.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (fault === 'rotation') ready({request: store.claimUnit().request});
if (fault === 'paused') { store.pause(stream); ready(); }
if (fault === 'before-commit') {
  // append has already written and fsynced PCM when it enters its DB transaction.
  store.transaction = () => ready();
  store.append(stream, frame(count));
}
if (fault === 'after-rename') {
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    rename(source, destination);
    if (String(source).endsWith('.wav.part')) ready();
  };
  syncBuiltinESMExports();
  store.stop(stream);
}
if (fault === 'partial-write' || fault === 'partial-write-stop') {
  const write = fs.writeSync;
  let injected = false;
  fs.writeSync = (fd, buffer, offset, length, position) => {
    if (!injected && fd !== 1 && buffer.byteLength === 16000) {
      injected = true;
      write(fd, buffer, offset, length / 2, position);
      fs.fsyncSync(fd);
      throw Object.assign(new Error('Injected disk full after a partial write'), {code: 'ENOSPC'});
    }
    return write(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  try { store.append(stream, frame(count)); }
  catch (error) {
    if (fault === 'partial-write-stop') store.stop(stream, 'Injected storage failure');
    ready({error: error.code});
  }
  throw new Error('The partial-write fault did not execute');
}
throw new Error('Unknown fault');
`;

async function killedRecording(t: TestContext, fault: Fault) {
  const root = mkdtempSync(join(tmpdir(), "meetive-recovery-"));
  const directory = join(root, "meeting");
  const stores: MeetingStore[] = [];
  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "--eval",
      childSource,
      directory,
      fault,
    ],
    {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let closed = false;
  const exited = new Promise<void>((resolveExit) =>
    child.once("close", () => {
      closed = true;
      resolveExit();
    }),
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr = (stderr + data).slice(-8_000);
  });
  t.after(async () => {
    if (!closed) child.kill("SIGKILL");
    await exited;
    for (const store of stores) store.close();
    const absolute = resolve(root);
    assert.ok(
      absolute.startsWith(resolve(tmpdir()) + sep + "meetive-recovery-"),
    );
    rmSync(absolute, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  const signal = await new Promise<ChildSignal>((resolveSignal, reject) => {
    let stdout = "";
    // Every frame is fsynced, so a busy disk can push the rotation case past 20 seconds.
    // A writer that dies is reported at once by "close"; this only bounds a hang.
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Writer did not reach ${fault}: ${stderr}`));
    }, 120_000);
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      reject(new Error(`Writer exited before ${fault} (${code}): ${stderr}`));
    });
    child.stdout.setEncoding("utf8").on("data", (data) => {
      stdout += data;
      if (!stdout.includes("\n")) return;
      clearTimeout(deadline);
      try {
        resolveSignal(
          JSON.parse(stdout.slice(0, stdout.indexOf("\n"))) as ChildSignal,
        );
      } catch (error) {
        reject(error);
      }
    });
  });
  assert.equal(signal.fault, fault);
  assert.equal(closed, false, "writer must still be alive when force killed");
  assert.equal(child.kill("SIGKILL"), true);
  await exited;
  const store = new MeetingStore(directory);
  stores.push(store);
  store.recover();
  return { store, signal, directory };
}

function assertCommittedPrefix(store: MeetingStore, signal: ChildSignal) {
  const count = signal.frames * 8_000;
  assert.equal(store.meeting.total_samples, count);
  assert.equal(store.meeting.capture_state, "interrupted");
  assert.equal(store.detail().gaps.length, 1);
  assert.deepEqual(
    store.readRange(signal.stream, 0, count),
    Buffer.concat(
      Array.from({ length: signal.frames }, (_, index) => frame(index)),
    ),
  );
  assert.throws(() => store.readRange(signal.stream, count, count + 1), /누락/);
  const chunks = store.db
    .prepare("SELECT path, samples, sealed FROM chunks ORDER BY start_sample")
    .all();
  for (const chunk of chunks) {
    assert.equal(chunk.sealed, 1);
    assert.ok(String(chunk.path).endsWith(".wav"));
    const audio = readFileSync(join(store.directory, String(chunk.path)));
    assert.equal(audio.toString("ascii", 0, 4), "RIFF");
    assert.equal(audio.readUInt32LE(4), audio.length - 8);
    assert.equal(audio.readUInt32LE(40), Number(chunk.samples) * 2);
    assert.equal(audio.length, 44 + Number(chunk.samples) * 2);
  }
  return chunks;
}

test("a killed writer recovers both sides of the 60-second WAV rotation and fences in-flight STT", async (t) => {
  const { store, signal, directory } = await killedRecording(t, "rotation");
  const chunks = assertCommittedPrefix(store, signal);
  assert.deepEqual(
    chunks.map((chunk) => chunk.samples),
    [960_000, 24_000],
  );
  assert.equal(
    store.meeting.transcription_state,
    "delayed",
    "a recovered minute of queued audio must not look real-time",
  );
  assert.equal(
    readdirSync(join(directory, "audio")).filter((file) =>
      file.endsWith(".part"),
    ).length,
    0,
  );
  assert.ok(signal.request);
  assert.equal(
    store.acceptStt(signal.request, {
      type: "result",
      job_id: signal.request.job_id,
      attempt_generation: signal.request.attempt_generation,
      segments: [],
      model_info: { engine: "test", model: "test", revision: "test" },
    }),
    false,
  );
  const retried = store.claimUnit();
  assert.equal(retried?.request.job_id, signal.request.job_id);
  assert.ok(
    retried!.request.attempt_generation > signal.request.attempt_generation,
  );
  store.recover();
  assertCommittedPrefix(store, signal);
  assert.equal(
    store.detail().gaps.length,
    1,
    "recovery must not duplicate recording gaps",
  );
  for (let unit = store.claimUnit(); unit; unit = store.claimUnit()) {
    store.acceptStt(unit.request, {
      type: "result",
      job_id: unit.request.job_id,
      attempt_generation: unit.request.attempt_generation,
      segments: [],
      model_info: { engine: "test", model: "test", revision: "test" },
    });
  }
  assert.equal(
    store.meeting.transcription_state,
    "complete",
    "delay clears when the durable queue is consumed",
  );
});

test("a killed paused process reopens as paused without inventing a crash gap", async (t) => {
  const {store, signal} = await killedRecording(t, "paused");
  assert.equal(store.meeting.capture_state, "paused");
  assert.equal(store.detail().gaps.length, 0);
  assert.equal(store.detail().pauses.length, 1);
  assert.equal(store.detail().pauses[0].end_ms, null);
  assert.deepEqual(store.readRange(signal.stream, 0, signal.frames * 8_000), Buffer.concat(Array.from({length: signal.frames}, (_, index) => frame(index))));
  const resumed = store.start();
  store.append(resumed, frame(99));
  store.stop(resumed);
  assert.equal(store.meeting.total_samples, (signal.frames + 1) * 8_000);
  assert.equal(store.detail().gaps.length, 0);
});

test("a kill after PCM fsync but before SQLite commit quarantines the exact uncommitted tail", async (t) => {
  const { store, signal, directory } = await killedRecording(
    t,
    "before-commit",
  );
  assertCommittedPrefix(store, signal);
  const files = readdirSync(join(directory, "audio")).filter((file) =>
    file.endsWith(".unverified"),
  );
  assert.equal(files.length, 1);
  const quarantined = join(directory, "audio", files[0]);
  assert.deepEqual(readFileSync(quarantined), frame(signal.frames));
  store.recover();
  assert.deepEqual(
    readFileSync(quarantined),
    frame(signal.frames),
    "recovery must retain the original uncertain audio",
  );
});

test("a kill between WAV rename and the chunk index update finds the finalized file", async (t) => {
  const { store, signal, directory } = await killedRecording(t, "after-rename");
  assertCommittedPrefix(store, signal);
  assert.equal(
    readdirSync(join(directory, "audio")).filter((file) =>
      file.endsWith(".wav"),
    ).length,
    1,
  );
  assert.equal(
    readdirSync(join(directory, "audio")).filter((file) =>
      file.endsWith(".part"),
    ).length,
    0,
  );
});

test("partial disk-write failure preserves the original committed recording and uncertain bytes separately", async (t) => {
  const { store, signal, directory } = await killedRecording(
    t,
    "partial-write",
  );
  assert.equal(signal.error, "ENOSPC");
  assertCommittedPrefix(store, signal);
  const files = readdirSync(join(directory, "audio")).filter((file) =>
    file.endsWith(".unverified"),
  );
  assert.equal(files.length, 1);
  assert.deepEqual(
    readFileSync(join(directory, "audio", files[0])),
    frame(signal.frames).subarray(0, 8_000),
  );
});

test("stopping after a storage failure must also quarantine the tail before sealing the WAV", async (t) => {
  const { store, signal, directory } = await killedRecording(
    t,
    "partial-write-stop",
  );
  assert.equal(signal.error, "ENOSPC");
  assertCommittedPrefix(store, signal);
  const files = readdirSync(join(directory, "audio")).filter((file) =>
    file.endsWith(".unverified"),
  );
  assert.equal(files.length, 1);
  assert.deepEqual(
    readFileSync(join(directory, "audio", files[0])),
    frame(signal.frames).subarray(0, 8_000),
  );
});
