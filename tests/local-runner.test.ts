import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalComputeManager } from "../src/inference/compute.ts";
import { LocalTranscriber } from "../src/inference/local.ts";
import {
  runLocalRecognition,
  gpuFallbackError,
} from "../src/inference/local-runner.ts";
import {
  getModelManifest,
  NATIVE_MANIFEST,
  VAD_MANIFEST,
} from "../src/inference/manifest.ts";
import type {
  LocalGpuDevice,
  SttRequest,
  SttResult,
} from "../src/shared/contracts.ts";

type TranscriberOptions = ConstructorParameters<typeof LocalTranscriber>[0];
const device: LocalGpuDevice = {
  id: "vk-0123456789abcdef0123456789abcdef",
  index: 3,
  name: "Fixture GPU",
  vendor: "Fixture",
  total_memory_bytes: 8 * 1024 ** 3,
  free_memory_bytes: 6 * 1024 ** 3,
};
const nativeDirectory = join(tmpdir(), "meetive-runner-native-fixture");
const model = getModelManifest("whisper-medium-q5_0");
const request: SttRequest = {
  type: "start",
  job_id: "runner-job",
  attempt_generation: 5,
  stream_id: "archived-source-stream",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 16000,
  owned_start_sample: 16000,
  owned_end_sample: 32000,
  sample_count: 16000,
  language: "ko",
  glossary: ["미티브"],
};
const pcm = Buffer.alloc(request.sample_count * 2, 7);
const setup = {
  nativeDirectory,
  modelPath: join(nativeDirectory, model.filename),
  model,
  temporaryDirectory: join(nativeDirectory, "request-tmp"),
  request,
  pcm,
};
const response = (backend: string): SttResult => ({
  type: "result",
  job_id: request.job_id,
  attempt_generation: request.attempt_generation,
  segments: [
    {
      text: "확인",
      start_sample: request.owned_start_sample,
      end_sample: request.owned_end_sample,
      timing_precision_ms: 10,
    },
  ],
  model_info: {
    engine: `fixture/${backend}`,
    model: model.id,
    revision: model.revision,
  },
});
async function manager(preference = "auto") {
  const compute = new LocalComputeManager({
    nativeDirectory,
    preference,
    cpuReady: () => true,
    verifyGpu: () => true,
    probe: async () => [device],
  });
  await compute.refresh();
  return compute;
}

test("GPU execution uses the resolved device while VAD stays in the CPU runtime", async () => {
  const compute = await manager();
  const controller = new AbortController();
  let created: TranscriberOptions | undefined;
  const expected = response("vulkan:3");
  const completed = await runLocalRecognition({
    ...setup,
    compute,
    signal: controller.signal,
    create: (options) => {
      created = options;
      return {
        transcribe: async (givenRequest, givenPcm, signal) => {
          assert.equal(givenRequest, request);
          assert.equal(givenPcm, pcm);
          assert.equal(signal, controller.signal);
          return expected;
        },
      };
    },
  });
  assert.ok(created);
  assert.equal(created.executablePath, compute.execution().executablePath);
  assert.equal(created.gpuDevice, 3);
  assert.equal(created.gpuDeviceId, device.id);
  assert.equal(created.model, model);
  assert.equal(created.modelPath, setup.modelPath);
  assert.equal(
    created.vadExecutablePath,
    join(nativeDirectory, NATIVE_MANIFEST.vadExecutable),
  );
  assert.equal(
    created.vadModelPath,
    join(nativeDirectory, VAD_MANIFEST.filename),
  );
  assert.equal(completed.result, expected);
  assert.equal(completed.execution.backend, "vulkan");
  assert.equal(completed.execution.device?.id, device.id);
});

test("native GPU errors retry exactly once on CPU with the identical request, audio, and model", async () => {
  for (const code of [
    "LOCAL_ENGINE_START_FAILED",
    "LOCAL_ENGINE_EXIT_1",
    "LOCAL_STT_TIMEOUT",
    "INVALID_LOCAL_STT_RESULT",
    "LOCAL_GPU_NOT_USED",
  ]) {
    const compute = await manager();
    const configs: TranscriberOptions[] = [];
    const originalPcm = Buffer.from(pcm);
    const originalRequest = structuredClone(request);
    let fallbacks = 0;
    const cpuResult = response("cpu");
    const completed = await runLocalRecognition({
      ...setup,
      compute,
      onFallback: () => {
        fallbacks++;
      },
      create: (options) => {
        configs.push(options);
        return {
          transcribe: async (givenRequest, givenPcm) => {
            assert.equal(givenRequest, request);
            assert.equal(givenPcm, pcm);
            assert.equal(options.model, model);
            assert.equal(options.modelPath, setup.modelPath);
            if (options.gpuDevice !== undefined) throw new Error(code);
            return cpuResult;
          },
        };
      },
    });
    assert.equal(configs.length, 2, code);
    assert.equal(configs[0].gpuDevice, 3);
    assert.equal(configs[1].gpuDevice, undefined);
    assert.equal(configs[1].gpuDeviceId, undefined);
    assert.equal(
      configs[1].executablePath,
      join(nativeDirectory, "whisper-cli.exe"),
    );
    assert.equal(fallbacks, 1);
    assert.equal(completed.execution.backend, "cpu");
    assert.equal(completed.execution.device, undefined);
    assert.equal(completed.result, cpuResult);
    assert.match(completed.result.model_info.engine, /cpu$/);
    assert.equal(completed.result.model_info.model, model.id);
    assert.equal(compute.execution().backend, "cpu");
    assert.deepEqual(pcm, originalPcm);
    assert.deepEqual(request, originalRequest);
  }
});

test("VAD, missing-model and input errors never trigger GPU fallback", async () => {
  for (const code of [
    "LOCAL_VAD_START_FAILED",
    "INVALID_LOCAL_VAD_RESULT",
    "LOCAL_VAD_TIMEOUT",
    "LOCAL_MODEL_NOT_INSTALLED",
    "LOCAL_ENGINE_NOT_INSTALLED",
    "INVALID_PCM",
    "STT_CANCELLED",
  ]) {
    const compute = await manager();
    let attempts = 0;
    let fallbacks = 0;
    const failure = new Error(code);
    await assert.rejects(
      runLocalRecognition({
        ...setup,
        compute,
        onFallback: () => {
          fallbacks++;
        },
        create: () => ({
          transcribe: async () => {
            attempts++;
            throw failure;
          },
        }),
      }),
      (error) => error === failure,
    );
    assert.equal(attempts, 1, code);
    assert.equal(fallbacks, 0, code);
    assert.equal(compute.execution().backend, "vulkan");
  }
  assert.equal(gpuFallbackError("LOCAL_ENGINE_EXIT_1"), false);
  assert.equal(
    gpuFallbackError(new Error("private speech LOCAL_ENGINE_EXIT_1")),
    false,
  );
});

test("cancellation before or during a GPU attempt prevents CPU fallback", async () => {
  for (const alreadyAborted of [true, false]) {
    const compute = await manager();
    const controller = new AbortController();
    const cancelled = new Error("TEST_USER_CANCELLED");
    if (alreadyAborted) controller.abort(cancelled);
    let attempts = 0;
    let fallbacks = 0;
    await assert.rejects(
      runLocalRecognition({
        ...setup,
        compute,
        signal: controller.signal,
        onFallback: () => {
          fallbacks++;
        },
        create: () => ({
          transcribe: async () => {
            attempts++;
            controller.abort(cancelled);
            throw new Error("LOCAL_ENGINE_EXIT_1");
          },
        }),
      }),
      (error) => error === cancelled,
    );
    assert.equal(attempts, alreadyAborted ? 0 : 1);
    assert.equal(fallbacks, 0);
    assert.equal(compute.execution().backend, "vulkan");
  }
});

test("a CPU failure is returned without retry and a failed GPU is not retried by the next job", async () => {
  const compute = await manager();
  let attempts = 0;
  let fallbacks = 0;
  const cpuFailure = new Error("LOCAL_ENGINE_EXIT_2");
  const failing = {
    ...setup,
    compute,
    onFallback: () => {
      fallbacks++;
    },
    create: (options: TranscriberOptions) => ({
      transcribe: async () => {
        attempts++;
        if (options.gpuDevice !== undefined)
          throw new Error("LOCAL_ENGINE_EXIT_1");
        throw cpuFailure;
      },
    }),
  };
  await assert.rejects(
    runLocalRecognition(failing),
    (error) => error === cpuFailure,
  );
  assert.equal(attempts, 2);
  assert.equal(fallbacks, 1);
  await assert.rejects(
    runLocalRecognition(failing),
    (error) => error === cpuFailure,
  );
  assert.equal(attempts, 3);
  assert.equal(fallbacks, 1);

  const cpu = await manager("cpu");
  let directAttempts = 0;
  await assert.rejects(
    runLocalRecognition({
      ...setup,
      compute: cpu,
      create: (options) => ({
        transcribe: async () => {
          directAttempts++;
          assert.equal(options.gpuDevice, undefined);
          throw cpuFailure;
        },
      }),
    }),
    (error) => error === cpuFailure,
  );
  assert.equal(directAttempts, 1);
});

test("local CLI arguments and persisted provenance distinguish GPU success from CPU fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-runner-arguments-"));
  const modelPath = join(directory, model.filename);
  await writeFile(
    modelPath,
    "fixture model; native process and VAD are stubbed",
  );
  try {
    for (const failGpu of [false, true]) {
      const compute = await manager();
      const argsByAttempt: string[][] = [];
      const completed = await runLocalRecognition({
        ...setup,
        compute,
        modelPath,
        temporaryDirectory: join(directory, "requests"),
        create: (options) => {
          const transcriber = new LocalTranscriber({
            ...options,
            executablePath: process.execPath,
          });
          const internal = transcriber as unknown as {
            speechDetector: {
              detectSpeech: () => Promise<
                { start_sample: number; end_sample: number }[]
              >;
            };
            run: (args: string[]) => Promise<void>;
          };
          internal.speechDetector.detectSpeech = async () => [
            { start_sample: 0, end_sample: request.sample_count },
          ];
          internal.run = async (args) => {
            argsByAttempt.push([...args]);
            const wav = await readFile(args[args.indexOf("--file") + 1]);
            assert.deepEqual(wav.subarray(44), pcm);
            if (failGpu && options.gpuDevice !== undefined)
              throw new Error("LOCAL_ENGINE_EXIT_1");
            await writeFile(
              `${args[args.indexOf("--output-file") + 1]}.json`,
              JSON.stringify({
                transcription: [
                  { text: "확인합니다", offsets: { from: 0, to: 750 } },
                ],
              }),
            );
          };
          return transcriber;
        },
      });
      const gpuArgs = argsByAttempt[0];
      assert.equal(gpuArgs[gpuArgs.indexOf("--device") + 1], "3");
      assert.equal(gpuArgs.includes("--no-gpu"), false);
      assert.equal(gpuArgs[gpuArgs.indexOf("--beam-size") + 1], "5");
      assert.ok(gpuArgs.includes("--no-fallback"));
      if (failGpu) {
        assert.equal(argsByAttempt.length, 2);
        assert.ok(argsByAttempt[1].includes("--no-gpu"));
        assert.equal(argsByAttempt[1].includes("--device"), false);
      } else assert.equal(argsByAttempt.length, 1);
      assert.equal(completed.execution.backend, failGpu ? "cpu" : "vulkan");
      assert.match(
        completed.result.model_info.engine,
        failGpu ? /\/cpu\// : /\/vulkan:3\//,
      );
      assert.equal(completed.result.model_info.model, model.id);
      assert.equal(completed.result.model_info.revision, model.revision);
      assert.equal(completed.result.segments[0].text, "확인합니다");
      assert.equal(
        completed.result.attempt_generation,
        request.attempt_generation,
      );
      assert.deepEqual(await readdir(join(directory, "requests")), []);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native process gets the selected UUID and CPU does not inherit a GPU assertion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-runner-identity-"));
  const previous = process.env.MEETIVE_VULKAN_DEVICE_UUID;
  process.env.MEETIVE_VULKAN_DEVICE_UUID = "stale-inherited-identity";
  try {
    for (const gpu of [true, false]) {
      const output = join(directory, gpu ? "gpu.json" : "cpu.json");
      const transcriber = new LocalTranscriber({
        executablePath: process.execPath,
        modelPath: join(directory, "unused-model.bin"),
        ...(gpu ? { gpuDevice: device.index, gpuDeviceId: device.id } : {}),
      }) as unknown as { run: (args: string[]) => Promise<void> };
      await transcriber.run([
        "--eval",
        'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ uuid: process.env.MEETIVE_VULKAN_DEVICE_UUID ?? null }))',
        output,
      ]);
      assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
        uuid: gpu ? device.id : null,
      });
    }
    assert.throws(
      () =>
        new LocalTranscriber({
          executablePath: process.execPath,
          modelPath: "unused",
          gpuDevice: 0,
        }),
      /INVALID_LOCAL_GPU_DEVICE/,
    );
  } finally {
    if (previous === undefined) delete process.env.MEETIVE_VULKAN_DEVICE_UUID;
    else process.env.MEETIVE_VULKAN_DEVICE_UUID = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
