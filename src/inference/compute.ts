import { spawn } from "node:child_process";
import { join } from "node:path";
import type {
  LocalComputeStatus,
  LocalDiagnostic,
  LocalGpuDevice,
} from "../shared/contracts.ts";
import { verifyFileSync } from "./models.ts";
import { GPU_MANIFEST } from "./gpu-manifest.ts";

export const isLocalComputePreference = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(?:auto|cpu|vulkan:[A-Za-z0-9._:-]{1,192})$/.test(value);
export const normalizeLocalCompute = (value: unknown): string =>
  isLocalComputePreference(value) ? value : "auto";

export function parseGpuDevices(output: string): LocalGpuDevice[] {
  if (Buffer.byteLength(output) > 65536)
    throw new Error("INVALID_GPU_PROBE_RESULT");
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("INVALID_GPU_PROBE_RESULT");
  }
  if (!parsed || !Array.isArray(parsed.devices) || parsed.devices.length > 32)
    throw new Error("INVALID_GPU_PROBE_RESULT");
  const ids = new Set<string>(),
    indexes = new Set<number>();
  return parsed.devices.map((device: LocalGpuDevice) => {
    if (
      !device ||
      typeof device.id !== "string" ||
      !/^[A-Za-z0-9._:-]{1,192}$/.test(device.id) ||
      !Number.isInteger(device.index) ||
      device.index < 0 ||
      device.index > 31 ||
      typeof device.name !== "string" ||
      !device.name.trim() ||
      device.name.length > 256 ||
      typeof device.vendor !== "string" ||
      device.vendor.length > 128 ||
      !Number.isSafeInteger(device.total_memory_bytes) ||
      device.total_memory_bytes < 0 ||
      !Number.isSafeInteger(device.free_memory_bytes) ||
      device.free_memory_bytes < 0 ||
      device.free_memory_bytes > device.total_memory_bytes ||
      ids.has(device.id) ||
      indexes.has(device.index)
    )
      throw new Error("INVALID_GPU_PROBE_RESULT");
    ids.add(device.id);
    indexes.add(device.index);
    return {
      id: device.id,
      index: device.index,
      name: device.name.trim(),
      vendor: device.vendor,
      total_memory_bytes: device.total_memory_bytes,
      free_memory_bytes: device.free_memory_bytes,
    };
  });
}

export async function probeGpuDevices(
  executablePath: string,
  signal?: AbortSignal,
): Promise<LocalGpuDevice[]> {
  signal?.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(executablePath, [], {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let length = 0,
      reason: string | undefined;
    const stop = (code: string) => {
      reason ??= code;
      child.kill();
    };
    const cancel = () => stop("GPU_PROBE_CANCELLED");
    const timer = setTimeout(() => stop("GPU_PROBE_TIMEOUT"), 15000);
    const clean = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout!.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 65536) {
        stop("INVALID_GPU_PROBE_RESULT");
        return;
      }
      if (!reason) chunks.push(chunk);
    });
    child.once("error", () => {
      clean();
      reject(new Error("GPU_PROBE_START_FAILED"));
    });
    child.once("close", (code) => {
      clean();
      if (reason) reject(new Error(reason));
      else if (code !== 0) reject(new Error("GPU_PROBE_FAILED"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
  signal?.throwIfAborted();
  return parseGpuDevices(output);
}

export interface LocalExecution {
  backend: "cpu" | "vulkan";
  executablePath: string;
  deviceName: string;
  device?: LocalGpuDevice;
}

/** No WMI-only guesses: selection uses the devices actually exposed by the bundled backend. */
export class LocalComputeManager {
  private preference: string;
  private devices: LocalGpuDevice[] = [];
  private probeError: string | null = null;
  private gpuFailure: string | null = null;
  private probing = false;
  private refreshTask: Promise<void> | undefined;
  private readonly controller = new AbortController();
  private readonly nativeDirectory: string;
  private readonly cpuReady: () => boolean;
  private readonly probe: (
    path: string,
    signal?: AbortSignal,
  ) => Promise<LocalGpuDevice[]>;
  private readonly verifyGpu: () => boolean;
  constructor(options: {
    nativeDirectory: string;
    preference?: string;
    cpuReady: () => boolean;
    probe?: (path: string, signal?: AbortSignal) => Promise<LocalGpuDevice[]>;
    verifyGpu?: () => boolean;
  }) {
    this.nativeDirectory = options.nativeDirectory;
    this.preference = normalizeLocalCompute(options.preference);
    this.cpuReady = options.cpuReady;
    this.probe = options.probe ?? probeGpuDevices;
    this.verifyGpu =
      options.verifyGpu ??
      (() => {
        try {
          const files = Object.entries(GPU_MANIFEST.files);
          return (
            files.length > 0 &&
            files.some(([name]) => name === GPU_MANIFEST.executable) &&
            files.some(([name]) => name === GPU_MANIFEST.probe) &&
            files.every(([name, digest]) =>
              verifyFileSync(
                join(this.nativeDirectory, "vulkan", name),
                digest,
              ),
            )
          );
        } catch {
          return false;
        }
      });
  }
  get selected(): string {
    return this.preference;
  }
  setPreference(value: string): void {
    if (!isLocalComputePreference(value))
      throw new Error("INVALID_LOCAL_COMPUTE");
    if (this.probing) throw new Error("GPU_PROBE_BUSY");
    if (
      value.startsWith("vulkan:") &&
      !this.devices.some((device) => `vulkan:${device.id}` === value)
    )
      throw new Error("LOCAL_DEVICE_UNAVAILABLE");
    this.preference = value;
    this.gpuFailure = null;
  }
  resetFailure(): void {
    this.gpuFailure = null;
  }
  gpuFailed(): void {
    this.gpuFailure =
      "GPU 인식을 완료하지 못해 같은 모델을 CPU로 처리합니다. 장치 새로고침 후 다시 시험할 수 있습니다.";
  }
  close(): void {
    this.controller.abort();
  }
  async refresh(): Promise<void> {
    if (this.refreshTask) return this.refreshTask;
    this.probing = true;
    this.refreshTask = (async () => {
      try {
        if (!this.verifyGpu()) throw new Error("GPU_RUNTIME_NOT_INSTALLED");
        this.devices = await this.probe(
          join(this.nativeDirectory, "vulkan", GPU_MANIFEST.probe),
          this.controller.signal,
        );
        this.probeError = null;
        this.gpuFailure = null;
      } catch (error) {
        this.devices = [];
        this.probeError =
          error instanceof Error &&
          error.message === "GPU_RUNTIME_NOT_INSTALLED"
            ? "GPU 실행 모듈을 확인하지 못해 CPU로 처리합니다. 최신 앱을 다시 설치하세요."
            : "GPU를 사용할 수 없어 CPU로 처리합니다. 그래픽 드라이버를 확인한 뒤 장치를 새로고침하세요.";
      } finally {
        this.probing = false;
      }
    })();
    try {
      await this.refreshTask;
    } finally {
      this.refreshTask = undefined;
    }
  }
  execution(forceCpu = false): LocalExecution {
    const device =
      this.preference === "auto"
        ? this.devices[0]
        : this.devices.find(
            (candidate) => `vulkan:${candidate.id}` === this.preference,
          );
    if (
      !forceCpu &&
      this.preference !== "cpu" &&
      !this.probing &&
      !this.gpuFailure &&
      device
    )
      return {
        backend: "vulkan",
        executablePath: join(
          this.nativeDirectory,
          "vulkan",
          GPU_MANIFEST.executable,
        ),
        deviceName: device.name,
        device,
      };
    return {
      backend: "cpu",
      executablePath: join(this.nativeDirectory, "whisper-cli.exe"),
      deviceName: "CPU",
    };
  }
  status(
    diagnosing = false,
    lastDiagnostic: LocalDiagnostic | null = null,
  ): LocalComputeStatus {
    const selected = this.execution();
    const reason =
      this.preference === "cpu"
        ? null
        : this.probing
          ? "사용 가능한 GPU를 확인하고 있습니다."
          : (this.gpuFailure ??
            this.probeError ??
            (selected.backend === "vulkan"
              ? null
              : this.preference === "auto"
                ? "사용 가능한 GPU가 없어 CPU로 처리합니다."
                : "저장된 GPU를 찾을 수 없어 CPU로 처리합니다. 장치를 다시 선택하세요."));
    return {
      devices: this.devices.map((device) => ({ ...device })),
      active_device: selected.deviceName,
      backend: selected.backend,
      ready: this.cpuReady(),
      reason,
      probing: this.probing,
      diagnosing,
      last_diagnostic: lastDiagnostic,
    };
  }
}
