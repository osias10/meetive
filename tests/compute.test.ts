import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  LocalComputeManager,
  isLocalComputePreference,
  normalizeLocalCompute,
  parseGpuDevices,
} from "../src/inference/compute.ts";
import { GPU_MANIFEST } from "../src/inference/gpu-manifest.ts";
import type { LocalGpuDevice } from "../src/shared/contracts.ts";

const gpu = (id = "uuid-card-a", index = 0): LocalGpuDevice => ({
  id,
  index,
  name: `GPU ${id}`,
  vendor: "Test vendor",
  total_memory_bytes: 8 * 1024 ** 3,
  free_memory_bytes: 6 * 1024 ** 3,
});
const output = (...devices: unknown[]) => JSON.stringify({ devices });

test("GPU probe parser rejects malformed JSON and bounded result violations", () => {
  for (const input of [
    "",
    "not-json",
    "null",
    "[]",
    "{}",
    '{"devices":null}',
    '{"devices":{}}',
    " ".repeat(65537),
    output(
      ...Array.from({ length: 33 }, (_, index) => gpu(`gpu-${index}`, index)),
    ),
  ]) {
    assert.throws(() => parseGpuDevices(input), /INVALID_GPU_PROBE_RESULT/);
  }
  assert.deepEqual(parseGpuDevices(output()), []);
});

test("GPU probe rejects duplicate stable IDs, duplicate indexes and untrusted identity values", () => {
  for (const devices of [
    [gpu(), gpu("uuid-card-a", 1)],
    [gpu(), gpu("uuid-card-b", 0)],
  ])
    assert.throws(
      () => parseGpuDevices(output(...devices)),
      /INVALID_GPU_PROBE_RESULT/,
    );
  for (const id of [
    "",
    " ",
    "../adapter",
    "card\n0",
    "a".repeat(193),
    12,
    null,
  ])
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), id })),
      /INVALID_GPU_PROBE_RESULT/,
    );
  for (const index of [-1, 32, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), index })),
      /INVALID_GPU_PROBE_RESULT/,
    );
});

test("GPU probe validates memory counters and strips unrelated probe fields", () => {
  for (const bytes of [-1, 0.5, "8192", null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), total_memory_bytes: bytes })),
      /INVALID_GPU_PROBE_RESULT/,
    );
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), free_memory_bytes: bytes })),
      /INVALID_GPU_PROBE_RESULT/,
    );
  }
  assert.throws(
    () =>
      parseGpuDevices(
        output({ ...gpu(), total_memory_bytes: 1024, free_memory_bytes: 2048 }),
      ),
    /INVALID_GPU_PROBE_RESULT/,
  );
  for (const name of ["", "  ", "x".repeat(257), null])
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), name })),
      /INVALID_GPU_PROBE_RESULT/,
    );
  for (const vendor of [null, "x".repeat(129)])
    assert.throws(
      () => parseGpuDevices(output({ ...gpu(), vendor })),
      /INVALID_GPU_PROBE_RESULT/,
    );
  assert.deepEqual(
    parseGpuDevices(
      output({
        ...gpu(),
        index: 31,
        name: "  Genuine device  ",
        total_memory_bytes: 0,
        free_memory_bytes: 0,
        executablePath: "untrusted.exe",
      }),
    ),
    [
      {
        ...gpu(),
        index: 31,
        name: "Genuine device",
        total_memory_bytes: 0,
        free_memory_bytes: 0,
      },
    ],
  );
});

test("persisted compute preferences normalize invalid values without trusting paths", () => {
  for (const preference of [
    "auto",
    "cpu",
    "vulkan:uuid-card-a",
    "vulkan:device.1:abcd_ef",
  ]) {
    assert.equal(isLocalComputePreference(preference), true);
    assert.equal(normalizeLocalCompute(preference), preference);
  }
  for (const preference of [
    null,
    0,
    {},
    "",
    "gpu",
    "vulkan:",
    "vulkan:../adapter",
    `vulkan:${"x".repeat(193)}`,
  ]) {
    assert.equal(isLocalComputePreference(preference), false);
    assert.equal(normalizeLocalCompute(preference), "auto");
  }
});

test("automatic mode uses CPU when probe is empty, unavailable or unverified", async () => {
  const probes = [
    async () => [],
    async () => {
      throw new Error("driver-private-details");
    },
  ];
  for (const probe of probes) {
    let ready = true;
    const manager = new LocalComputeManager({
      nativeDirectory: "native-fixture",
      cpuReady: () => ready,
      verifyGpu: () => true,
      probe,
    });
    assert.equal(manager.execution().backend, "cpu");
    await manager.refresh();
    assert.equal(manager.execution().backend, "cpu");
    assert.equal(
      manager.execution().executablePath,
      join("native-fixture", "whisper-cli.exe"),
    );
    assert.equal(manager.status().active_device, "CPU");
    assert.equal(manager.status().ready, true);
    assert.ok(manager.status().reason);
    assert.equal(
      manager.status().reason!.includes("driver-private-details"),
      false,
    );
    ready = false;
    assert.equal(manager.status().ready, false);
  }
  let probed = false;
  const unavailable = new LocalComputeManager({
    nativeDirectory: "native-fixture",
    cpuReady: () => true,
    verifyGpu: () => false,
    probe: async () => {
      probed = true;
      return [gpu()];
    },
  });
  await unavailable.refresh();
  assert.equal(probed, false);
  assert.equal(unavailable.execution().backend, "cpu");
  assert.match(unavailable.status().reason!, /실행 모듈/);
});

test("stored stable GPU identity resolves a new index and does not silently switch to a different GPU", async () => {
  let devices = [gpu("uuid-card-a", 0), gpu("uuid-card-b", 1)];
  const manager = new LocalComputeManager({
    nativeDirectory: "native-fixture",
    preference: "vulkan:uuid-card-b",
    cpuReady: () => true,
    verifyGpu: () => true,
    probe: async () => devices,
  });
  await manager.refresh();
  assert.equal(manager.execution().device?.index, 1);
  assert.equal(
    manager.execution().executablePath,
    join("native-fixture", "vulkan", GPU_MANIFEST.executable),
  );
  devices = [gpu("uuid-card-b", 0), gpu("uuid-card-a", 1)];
  await manager.refresh();
  assert.equal(manager.execution().device?.id, "uuid-card-b");
  assert.equal(manager.execution().device?.index, 0);
  devices = [gpu("uuid-card-a", 0)];
  await manager.refresh();
  assert.equal(manager.selected, "vulkan:uuid-card-b");
  assert.equal(manager.execution().backend, "cpu");
  assert.match(manager.status().reason!, /저장된 GPU/);
  assert.throws(
    () => manager.setPreference("vulkan:missing-card"),
    /LOCAL_DEVICE_UNAVAILABLE/,
  );
  assert.equal(manager.selected, "vulkan:uuid-card-b");
});

test("explicit CPU wins over available GPUs and exposed status cannot mutate GPU selection", async () => {
  const manager = new LocalComputeManager({
    nativeDirectory: "native-fixture",
    preference: "cpu",
    cpuReady: () => true,
    verifyGpu: () => true,
    probe: async () => [gpu()],
  });
  await manager.refresh();
  assert.equal(manager.execution().backend, "cpu");
  assert.equal(manager.status().reason, null);
  manager.setPreference("auto");
  assert.equal(manager.execution().backend, "vulkan");
  const status = manager.status();
  status.devices[0].id = "external-change";
  status.devices[0].index = 31;
  assert.equal(manager.execution().device?.id, "uuid-card-a");
  assert.equal(manager.execution().device?.index, 0);
  assert.equal(manager.execution(true).backend, "cpu");
  assert.equal(manager.execution().backend, "vulkan");
  assert.throws(
    () => manager.setPreference("vulkan:../../wrong"),
    /INVALID_LOCAL_COMPUTE/,
  );
});

test("GPU failure suppresses subsequent GPU attempts until a successful refresh", async () => {
  const manager = new LocalComputeManager({
    nativeDirectory: "native-fixture",
    preference: "vulkan:uuid-card-a",
    cpuReady: () => true,
    verifyGpu: () => true,
    probe: async () => [gpu()],
  });
  await manager.refresh();
  manager.gpuFailed();
  assert.equal(manager.selected, "vulkan:uuid-card-a");
  assert.equal(manager.execution().backend, "cpu");
  assert.match(manager.status().reason!, /같은 모델을 CPU/);
  await manager.refresh();
  assert.equal(manager.execution().backend, "vulkan");
  assert.equal(manager.status().reason, null);
});

test("refresh shares one probe and prevents selection while hardware discovery is running", async () => {
  let release!: (devices: LocalGpuDevice[]) => void;
  let probes = 0;
  let probePath: string | undefined;
  let probeSignal: AbortSignal | undefined;
  const manager = new LocalComputeManager({
    nativeDirectory: "native-fixture",
    cpuReady: () => true,
    verifyGpu: () => true,
    probe: (path, signal) => {
      probes++;
      probePath = path;
      probeSignal = signal;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const first = manager.refresh();
  const second = manager.refresh();
  assert.equal(probes, 1);
  assert.equal(probePath, join("native-fixture", "vulkan", GPU_MANIFEST.probe));
  assert.equal(manager.status().probing, true);
  assert.equal(manager.execution().backend, "cpu");
  assert.throws(() => manager.setPreference("cpu"), /GPU_PROBE_BUSY/);
  release([gpu()]);
  await Promise.all([first, second]);
  assert.equal(manager.status().probing, false);
  assert.equal(manager.execution().backend, "vulkan");
  manager.close();
  assert.equal(probeSignal?.aborted, true);
});
