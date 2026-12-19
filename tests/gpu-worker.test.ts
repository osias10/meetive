import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

// Only the inference boundary is stubbed; real worker RPC, locking and local settings run unchanged.
const bootstrap = `
const {parentPort,workerData} = require('node:worker_threads');
let release, held=true;
parentPort.on('message', message => {
  if(message.control === 'release') { held=false; release?.(); }
});
(async()=>{
 const {ModelManager}=await import(${JSON.stringify(new URL("../src/inference/models.ts", import.meta.url).href)});
 const originalStatus=ModelManager.prototype.status;
 ModelManager.prototype.status=function(){return {...originalStatus.call(this),ready:true,installed:true,engine_ready:true,error:null};};
 const {LocalComputeManager}=await import(${JSON.stringify(new URL("../src/inference/compute.ts", import.meta.url).href)});
 LocalComputeManager.prototype.refresh=async function(){this.devices=[{id:'vk-test',index:0,name:'Synthetic test GPU',vendor:'test',total_memory_bytes:1000,free_memory_bytes:1000}];};
 const {LocalTranscriber}=await import(${JSON.stringify(new URL("../src/inference/local.ts", import.meta.url).href)});
 LocalTranscriber.prototype.transcribe=async function(request,pcm,signal){
   parentPort.postMessage({test_call:{request,bytes:pcm.length,gpu:this.gpuDevice}});
   if(held) await new Promise((resolve,reject)=>{
     release=resolve; signal?.addEventListener('abort',()=>reject(new Error('STT_CANCELLED')),{once:true});
   });
   signal?.throwIfAborted();
   return {type:'result',job_id:request.job_id,attempt_generation:request.attempt_generation,
     segments:[{start_sample:request.owned_start_sample,end_sample:request.owned_end_sample,text:'합성 시험 발언',timing_precision_ms:1000}],
     model_info:{engine:'test-only',model:'test-only',revision:'test-only'}};
 };
 await import(${JSON.stringify(new URL("../src/core/worker.ts", import.meta.url).href)});
})().catch(error=>{throw error});`;

async function fixture(t: TestContext, preference: unknown = "auto") {
  const root = mkdtempSync(join(tmpdir(), "meetive-gpu-worker-"));
  const native = join(root, "native");
  mkdirSync(native);
  copyFileSync(
    resolve("native/diagnostic-ko.wav"),
    join(native, "diagnostic-ko.wav"),
  );
  const worker = new Worker(bootstrap, {
    eval: true,
    execArgv: ["--experimental-transform-types"],
    workerData: {
      dataDirectory: root,
      storageDirectory: join(root, "meetings"),
      storageRoots: [],
      nativeDirectory: native,
      serverUrl: "",
      apiKey: "",
      lastSttMode: "local",
      localCompute: preference,
    },
  });
  const calls: any[] = [];
  let seq = 0;
  const pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  let onReady!: () => void;
  const ready = new Promise<void>((done) => {
    onReady = done;
  });
  worker.on("message", (message) => {
    if (message.ready) onReady();
    if (message.test_call) calls.push(message.test_call);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.result);
  });
  worker.on("error", (error) => {
    for (const entry of pending.values()) entry.reject(error instanceof Error ? error : new Error(String(error)));
  });
  const rpc = (method: string, ...args: unknown[]) =>
    new Promise<any>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, method, args });
    });
  t.after(async () => {
    await rpc("shutdown");
    await worker.terminate();
    assert.ok(
      resolve(root).startsWith(resolve(tmpdir()) + sep + "meetive-gpu-worker-"),
    );
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  await ready;
  return {
    rpc,
    calls,
    release: () => worker.postMessage({ control: "release" }),
  };
}
async function waitFor(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    assert.ok(Date.now() < end, "Worker did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test(
  "speed diagnosis locks device/model changes and uses bundled synthetic audio without creating a meeting",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    await f.rpc("setLocalCompute", "cpu");
    const pending = f.rpc("diagnoseLocalModel");
    await waitFor(() => f.calls.length === 1);
    assert.equal(
      (await f.rpc("getState")).settings.local_compute_status.diagnosing,
      true,
    );
    const meeting = await f.rpc("createMeeting", {
      title: "test",
      stt_mode: "local",
      auto_summary: false,
      glossary: [],
    });
    for (const [method, args] of [
      ["setLocalCompute", ["auto"]],
      ["selectModel", ["whisper-medium-q5_0"]],
      ["refreshLocalDevices", []],
      ["diagnoseLocalModel", []],
      ["startCapture", [meeting.meeting.id]],
    ] as [string, unknown[]][])
      await assert.rejects(f.rpc(method, ...args));
    f.release();
    const result = await pending;
    assert.equal(result.passed, true);
    assert.equal(result.backend, "cpu");
    assert.equal(result.audio_seconds, 9.47);
    assert.equal(f.calls[0].gpu, undefined);
    assert.equal(f.calls[0].request.stream_id, "synthetic-diagnostic");
    assert.equal(f.calls[0].bytes, 151520 * 2);
    const state = await f.rpc("getState");
    assert.equal(state.settings.local_compute_status.diagnosing, false);
    assert.equal(
      state.settings.local_compute_status.last_diagnostic.transcript,
      "합성 시험 발언",
    );
    assert.equal(state.meetings.length, 1);
    assert.deepEqual(
      (await f.rpc("getMeeting", meeting.meeting.id)).segments,
      [],
    );
    const { stream_id } = await f.rpc("startCapture", meeting.meeting.id);
    await assert.rejects(f.rpc("setLocalCompute", "auto"), /녹음/);
    await assert.rejects(f.rpc("refreshLocalDevices"), /녹음/);
    await assert.rejects(f.rpc("diagnoseLocalModel"), /녹음/);
    await f.rpc("stopCapture", stream_id);
  },
);

test(
  "invalid saved device settings default to auto and malformed IPC cannot mutate the selected device",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, { exe: "untrusted" });
    assert.equal((await f.rpc("getState")).settings.local_compute, "auto");
    await f.rpc("setLocalCompute", "vulkan:vk-test");
    for (const invalid of [
      null,
      3,
      {},
      "vulkan:../unsafe",
      "vulkan:unknown",
      "CUDA",
      "",
    ])
      await assert.rejects(f.rpc("setLocalCompute", invalid));
    const state = await f.rpc("getState");
    assert.equal(state.settings.local_compute, "vulkan:vk-test");
    assert.equal(state.settings.local_compute_status.backend, "vulkan");
    assert.equal(
      state.settings.local_compute_status.active_device,
      "Synthetic test GPU",
    );
    assert.equal(f.calls.length, 0);
  },
);
