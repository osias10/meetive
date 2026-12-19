import { test } from "node:test";
import assert from "node:assert/strict";
import { PcmWriteQueue } from "./pcm-queue.ts";

const frame = (value: number, length = 8000): ArrayBuffer =>
  new Int16Array(length).fill(value).buffer;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a final frame arriving around drain completion is never stranded before shutdown", async () => {
  // Exercise the Promise.race/write completion boundaries, including drain's
  // completion before its promise's finally callback has cleared `draining`.
  for (let boundary = 0; boundary < 8; boundary++) {
    const written: number[] = [];
    const queue = new PcmWriteQueue(
      async (pcm) => {
        written.push(new Int16Array(pcm)[0]);
      },
      (error) => {
        throw error;
      },
    );
    queue.append(frame(1));
    for (let index = 0; index < boundary; index++) await Promise.resolve();
    queue.append(frame(2, 517));
    await queue.finish();
    assert.deepEqual(
      written,
      [1, 2],
      `Frame lost at completion boundary ${boundary}`,
    );
    assert.equal(queue.pendingSamples, 0);
  }
});

test("PCM writes are serialized and final short frame drains before finish resolves", async () => {
  const releases: (() => void)[] = [];
  const written: number[] = [];
  let inFlight = 0;
  const queue = new PcmWriteQueue(
    async (pcm) => {
      assert.equal(inFlight++, 0);
      written.push(new Int16Array(pcm)[0]);
      await new Promise<void>((resolve) => releases.push(resolve));
      inFlight--;
    },
    (error) => {
      throw error;
    },
  );
  queue.append(frame(1));
  queue.append(frame(2));
  queue.append(frame(3, 517));
  let complete = false;
  const finish = queue.finish().then(() => {
    complete = true;
  });
  assert.deepEqual(written, [1]);
  assert.equal(queue.pendingSamples, 16517);
  releases.shift()!();
  await turn();
  assert.deepEqual(written, [1, 2]);
  assert.equal(complete, false);
  releases.shift()!();
  await turn();
  assert.deepEqual(written, [1, 2, 3]);
  assert.equal(complete, false);
  releases.shift()!();
  await finish;
  assert.equal(queue.pendingSamples, 0);
  assert.equal(queue.append(frame(4)), false);
});

test("backlog limit stops capture once while preserving the accepted queue", async () => {
  let release!: () => void;
  const written: number[] = [];
  let interrupted = 0;
  const queue = new PcmWriteQueue(
    async (pcm) => {
      written.push(new Int16Array(pcm)[0]);
      if (written.length === 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
    },
    () => interrupted++,
    16000,
  );
  assert.equal(queue.append(frame(1)), true);
  assert.equal(queue.append(frame(2)), true);
  assert.equal(queue.append(frame(3)), false);
  assert.equal(queue.append(frame(4)), false);
  assert.equal(interrupted, 1);
  const finish = assert.rejects(queue.finish(), /저장 대기/);
  release();
  await finish;
  assert.deepEqual(written, [1, 2]);
  assert.equal(queue.pendingSamples, 0);
});

test("dead storage writer times out and releases shutdown instead of recording forever", async () => {
  let interrupted = 0;
  let writeCount = 0;
  const queue = new PcmWriteQueue(
    () => {
      writeCount++;
      return new Promise<void>(() => {});
    },
    () => interrupted++,
    160000,
    20,
  );
  queue.append(frame(1));
  queue.append(frame(2));
  await assert.rejects(queue.finish(), /응답하지 않습니다/);
  assert.equal(interrupted, 1);
  assert.equal(
    writeCount,
    1,
    "Unconfirmed frames must not be skipped to later frames",
  );
  assert.equal(queue.pendingSamples, 16000);
});

test("storage rejection surfaces once and does not report uncommitted frames as persisted", async () => {
  let interrupted = 0;
  const queue = new PcmWriteQueue(
    async () => {
      throw new Error("디스크 공간 부족");
    },
    () => interrupted++,
  );
  queue.append(frame(1));
  queue.append(frame(2));
  await assert.rejects(queue.finish(), /디스크 공간 부족/);
  assert.equal(interrupted, 1);
  assert.equal(queue.pendingSamples, 16000);
});
