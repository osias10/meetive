import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Use the real capture/queue implementation, replacing only Vite's asset URL import.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./capture.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  plugins: [
    {
      name: "worklet-asset-url",
      setup(builder) {
        builder.onResolve({ filter: /worklet\.js\?url$/ }, () => ({
          path: "worklet-url",
          namespace: "test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({
          contents: 'export default "mock-worklet.js";',
        }));
      },
    },
  ],
});
const { AudioCapture } = (await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
)) as typeof import("./capture.ts");

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

class FakeTrack {
  readyState = "live";
  onended: (() => void) | null = null;
  stops = 0;
  stop() {
    this.readyState = "ended";
    this.stops++;
  }
  end() {
    this.readyState = "ended";
    this.onended?.();
  }
}

class FakeMedia {
  track = new FakeTrack();
  failConnection = false;
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return [this.track];
  }
}

class FakeNode {
  connected = false;
  gain = { value: 1 };
  constructor(readonly media?: FakeMedia) {}
  connect(_destination: unknown) {
    if (this.media?.failConnection) throw new Error("source connection failed");
    this.connected = true;
  }
  disconnect() {
    this.connected = false;
  }
}

async function captureFixture(t: TestContext) {
  const constraints: MediaStreamConstraints[] = [];
  const acquisitions: (() => Promise<FakeMedia>)[] = [];
  const contexts: FakeContext[] = [];
  const processors: FakeProcessor[] = [];
  const initial = new FakeMedia();
  acquisitions.push(async () => initial);
  class FakeContext {
    state = "running";
    sampleRate = 48000;
    destination = new FakeNode();
    sources: FakeNode[] = [];
    onstatechange: (() => void) | null = null;
    audioWorklet = { addModule: async (_url: string) => {} };
    constructor() {
      contexts.push(this);
    }
    createMediaStreamSource(media: FakeMedia) {
      const source = new FakeNode(media);
      this.sources.push(source);
      return source;
    }
    createGain() {
      return new FakeNode();
    }
    async resume() {
      this.state = "running";
    }
    async close() {
      this.state = "closed";
      this.onstatechange?.();
    }
  }
  class FakeProcessor extends FakeNode {
    onprocessorerror: (() => void) | null = null;
    messages: string[] = [];
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (message: { type: string }) => {
        this.messages.push(message.type);
        if (message.type === "flush")
          queueMicrotask(() =>
            this.port.onmessage?.({ data: { type: "flushed" } }),
          );
      },
      close() {},
    };
    constructor(..._args: unknown[]) {
      super();
      processors.push(this);
    }
    pcm(value: number) {
      this.port.onmessage?.({
        data: { type: "pcm", pcm: new Int16Array([value]).buffer },
      });
    }
  }
  const replacements: Record<string, unknown> = {
    navigator: {
      mediaDevices: {
        getUserMedia: (request: MediaStreamConstraints) => {
          constraints.push(request);
          assert.ok(acquisitions.length, "Unexpected microphone request");
          return acquisitions.shift()!();
        },
      },
    },
    AudioContext: FakeContext,
    AudioWorkletNode: FakeProcessor,
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(replacements)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const capture = await AudioCapture.prepare("initial");
  const written: number[] = [];
  const interrupted: string[] = [];
  capture.start(
    async (pcm) => {
      written.push(new Int16Array(pcm)[0]);
    },
    () => {},
    (reason) => interrupted.push(reason),
  );
  t.after(async () => {
    await capture.stop().catch(() => {});
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return {
    capture,
    initial,
    acquisitions,
    constraints,
    contexts,
    processors,
    written,
    interrupted,
  };
}

test("switch keeps old microphone alive until replacement connects and preserves the PCM pipeline", async (t) => {
  const f = await captureFixture(t);
  const pending = deferred<FakeMedia>();
  const replacement = new FakeMedia();
  f.acquisitions.push(() => pending.promise);
  f.processors[0].pcm(1);
  const switching = f.capture.switchDevice("second");
  assert.equal(f.initial.track.readyState, "live");
  assert.equal(f.contexts[0].sources[0].connected, true);
  f.processors[0].pcm(2);
  pending.resolve(replacement);
  await switching;
  f.processors[0].pcm(3);
  await f.capture.stop();
  assert.deepEqual(f.written, [1, 2, 3]);
  assert.equal(f.contexts.length, 1);
  assert.equal(f.processors.length, 1);
  assert.equal(f.capture.inputRate, 48000);
  assert.deepEqual(f.processors[0].messages, ["flush"]);
  assert.equal(f.initial.track.stops, 1);
  assert.equal(replacement.track.stops, 1);
  assert.deepEqual((f.constraints[1].audio as MediaTrackConstraints).deviceId, {
    exact: "second",
  });
  assert.deepEqual(f.interrupted, []);
});

test("failed microphone acquisition keeps recording and permits another switch", async (t) => {
  const f = await captureFixture(t);
  f.acquisitions.push(async () => {
    throw new Error("device unavailable");
  });
  await assert.rejects(f.capture.switchDevice("missing"), /device unavailable/);
  assert.equal(f.initial.track.readyState, "live");
  assert.equal(f.contexts[0].sources[0].connected, true);
  f.processors[0].pcm(10);
  const replacement = new FakeMedia();
  f.acquisitions.push(async () => replacement);
  await f.capture.switchDevice();
  await turn();
  assert.deepEqual(f.written, [10]);
  assert.equal(
    (f.constraints[2].audio as MediaTrackConstraints).deviceId,
    undefined,
  );
  assert.deepEqual(f.interrupted, []);
});

test("failed replacement connection releases the new device without disconnecting the current one", async (t) => {
  const f = await captureFixture(t);
  const replacement = new FakeMedia();
  replacement.failConnection = true;
  f.acquisitions.push(async () => replacement);
  await assert.rejects(
    f.capture.switchDevice("broken"),
    /source connection failed/,
  );
  assert.equal(replacement.track.stops, 1);
  assert.equal(f.initial.track.stops, 0);
  assert.equal(f.contexts[0].sources[0].connected, true);
  assert.deepEqual(f.interrupted, []);
});

test("stop cancels a pending switch immediately and releases a device returned after shutdown", async (t) => {
  const f = await captureFixture(t);
  const pending = deferred<FakeMedia>();
  f.acquisitions.push(() => pending.promise);
  const switching = assert.rejects(
    f.capture.switchDevice("delayed"),
    /변경을 취소/,
  );
  await f.capture.stop();
  await switching;
  assert.equal(f.contexts[0].state, "closed");
  assert.equal(f.initial.track.stops, 1);
  const late = new FakeMedia();
  pending.resolve(late);
  await turn();
  assert.equal(late.track.stops, 1);
  assert.equal(f.contexts[0].sources.length, 1);
  await assert.rejects(f.capture.switchDevice("again"), /녹음 중에만/);
});

test("concurrent switches are rejected without opening or adopting another device", async (t) => {
  const f = await captureFixture(t);
  const pending = deferred<FakeMedia>();
  f.acquisitions.push(() => pending.promise);
  const first = f.capture.switchDevice("first");
  await assert.rejects(f.capture.switchDevice("second"), /변경하고 있습니다/);
  assert.equal(f.constraints.length, 2);
  pending.resolve(new FakeMedia());
  await first;
  assert.deepEqual(f.interrupted, []);
});

test("queued old ended event is ignored but replacement ended event still stops recording", async (t) => {
  const f = await captureFixture(t);
  const queuedOldEnded = f.initial.track.onended!;
  const replacement = new FakeMedia();
  f.acquisitions.push(async () => replacement);
  await f.capture.switchDevice("replacement");
  queuedOldEnded();
  assert.deepEqual(f.interrupted, []);
  assert.equal(replacement.track.stops, 0);
  replacement.track.end();
  await f.capture.stop();
  assert.equal(f.interrupted.length, 1);
  assert.match(f.interrupted[0], /마이크 연결/);
  assert.equal(f.contexts[0].state, "closed");
});

test("current microphone ending during a pending change cancels it and releases the late replacement", async (t) => {
  const f = await captureFixture(t);
  const pending = deferred<FakeMedia>();
  f.acquisitions.push(() => pending.promise);
  const switching = assert.rejects(
    f.capture.switchDevice("delayed"),
    /변경을 취소/,
  );
  f.initial.track.end();
  await switching;
  await f.capture.stop();
  const replacement = new FakeMedia();
  pending.resolve(replacement);
  await turn();
  assert.equal(f.interrupted.length, 1);
  assert.equal(replacement.track.stops, 1);
  assert.equal(f.contexts[0].sources.length, 1);
});

test("an already ended replacement is rejected while the previous microphone remains usable", async (t) => {
  const f = await captureFixture(t);
  const replacement = new FakeMedia();
  replacement.track.end();
  f.acquisitions.push(async () => replacement);
  await assert.rejects(f.capture.switchDevice("ended"), /사용할 수 없습니다/);
  assert.equal(f.initial.track.readyState, "live");
  assert.equal(f.contexts[0].sources[0].connected, true);
  assert.equal(replacement.track.stops, 1);
  assert.deepEqual(f.interrupted, []);
});
