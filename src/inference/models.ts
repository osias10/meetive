import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ModelStatus } from "../shared/contracts.ts";
import {
  getModelManifest,
  MODEL_CATALOG,
  MODEL_MANIFEST,
  NATIVE_MANIFEST,
  VAD_MANIFEST,
  type LocalModelArtifact,
} from "./manifest.ts";
export { MODEL_CATALOG, MODEL_MANIFEST, NATIVE_MANIFEST } from "./manifest.ts";

export interface ArtifactDigest {
  bytes: number;
  sha256: string;
}

export function verifyFileSync(
  path: string,
  expected: ArtifactDigest,
): boolean {
  if (!existsSync(path) || statSync(path).size !== expected.bytes) return false;
  const hash = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex") === expected.sha256;
  } finally {
    closeSync(descriptor);
  }
}

/** Hash/size validation happens before rename, leaving any previous model intact on failure. */
export async function installVerifiedArtifact(
  source: Readable,
  destination: string,
  expected: ArtifactDigest,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const partial = `${destination}.${randomUUID()}.part`;
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > expected.bytes) {
        callback(new Error("MODEL_SIZE_MISMATCH"));
        return;
      }
      hash.update(chunk);
      onProgress?.(size / expected.bytes);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      source,
      meter,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (size !== expected.bytes || hash.digest("hex") !== expected.sha256)
      throw new Error("MODEL_CHECKSUM_MISMATCH");
    const handle = await open(partial, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await rename(partial, destination);
  } finally {
    await rm(partial, { force: true });
  }
}

export class ModelManager {
  readonly executablePath: string;
  private readonly directory: string;
  private selectedId: string;
  private readonly verified = new Set<string>();
  private readonly errors = new Map<string, string>();
  private nativeReady = false;
  private progress: number | null = null;
  private installingModel: string | null = null;

  constructor(options: {
    modelDirectory: string;
    nativeDirectory: string;
    selectedModelId?: string;
  }) {
    this.directory = options.modelDirectory;
    this.selectedId = getModelManifest(
      options.selectedModelId ?? MODEL_MANIFEST.id,
    ).id;
    this.executablePath = join(options.nativeDirectory, "whisper-cli.exe");
    for (const model of MODEL_CATALOG) {
      const path = join(this.directory, model.filename);
      try {
        if (verifyFileSync(path, model)) this.verified.add(model.id);
        else if (existsSync(path))
          this.errors.set(model.id, "MODEL_CHECKSUM_MISMATCH");
      } catch {
        this.errors.set(model.id, "MODEL_VALIDATION_FAILED");
      }
    }
    try {
      this.nativeReady =
        existsSync(this.executablePath) &&
        verifyFileSync(this.executablePath, {
          bytes: 479232,
          sha256: NATIVE_MANIFEST.executableSha256,
        }) &&
        verifyFileSync(
          join(options.nativeDirectory, NATIVE_MANIFEST.vadExecutable),
          {
            bytes: NATIVE_MANIFEST.vadExecutableBytes,
            sha256: NATIVE_MANIFEST.vadExecutableSha256,
          },
        ) &&
        verifyFileSync(
          join(options.nativeDirectory, VAD_MANIFEST.filename),
          VAD_MANIFEST,
        ) &&
        [
          "ggml.dll",
          "ggml-base.dll",
          "whisper.dll",
          "ggml-cpu-x64.dll",
          "msvcp140.dll",
          "vcruntime140.dll",
        ].every((filename) =>
          existsSync(join(options.nativeDirectory, filename)),
        );
    } catch {
      this.nativeReady = false;
    }
  }

  get manifest(): LocalModelArtifact {
    return getModelManifest(this.selectedId);
  }

  get modelPath(): string {
    return join(this.directory, this.manifest.filename);
  }

  /** Missing models may be selected: recording remains available while STT waits for installation. */
  select(modelId: string): void {
    const model = getModelManifest(modelId);
    if (this.installingModel) throw new Error("MODEL_INSTALL_IN_PROGRESS");
    this.selectedId = model.id;
  }

  status(): ModelStatus {
    const profiles = MODEL_CATALOG.map((model) => ({
      id: model.id,
      name: model.name,
      tier: model.tier,
      description: model.description,
      hardware_hint: model.hardware_hint,
      filename: model.filename,
      bytes: model.bytes,
      sha256: model.sha256,
      revision: model.revision,
      installed: this.verified.has(model.id),
      ready: this.verified.has(model.id) && this.nativeReady,
      selected: this.selectedId === model.id,
      progress: this.installingModel === model.id ? this.progress : null,
      error: this.errors.get(model.id) ?? null,
    }));
    return {
      installed: this.verified.has(this.selectedId),
      ready: this.verified.has(this.selectedId) && this.nativeReady,
      model: this.selectedId,
      selected_model_id: this.selectedId,
      engine_ready: this.nativeReady,
      installing_model: this.installingModel,
      profiles,
      progress: this.progress,
      error:
        this.errors.get(this.selectedId) ??
        (this.nativeReady ? null : "LOCAL_ENGINE_NOT_INSTALLED"),
    };
  }

  async download(
    onProgress?: (fraction: number) => void,
    signal?: AbortSignal,
    modelId = this.selectedId,
  ): Promise<void> {
    const model = getModelManifest(modelId);
    await this.install(
      model,
      async () => {
        const response = await fetch(model.url, {
          signal,
          redirect: "follow",
        });
        if (!response.ok || !response.body)
          throw new Error(`MODEL_DOWNLOAD_HTTP_${response.status}`);
        return Readable.fromWeb(
          response.body as Parameters<typeof Readable.fromWeb>[0],
        );
      },
      onProgress,
      signal,
    );
  }

  async import(
    filePath: string,
    onProgress?: (fraction: number) => void,
    modelId = this.selectedId,
  ): Promise<void> {
    await this.install(
      getModelManifest(modelId),
      async () => createReadStream(filePath),
      onProgress,
    );
  }

  private async install(
    model: LocalModelArtifact,
    source: () => Promise<Readable>,
    onProgress?: (fraction: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.installingModel) throw new Error("MODEL_INSTALL_IN_PROGRESS");
    this.installingModel = model.id;
    this.errors.delete(model.id);
    this.progress = 0;
    try {
      await mkdir(this.directory, { recursive: true });
      await installVerifiedArtifact(
        await source(),
        join(this.directory, model.filename),
        model,
        (fraction) => {
          this.progress = fraction;
          onProgress?.(fraction);
        },
        signal,
      );
      this.verified.add(model.id);
    } catch (error) {
      const code =
        error instanceof Error && /^MODEL_[A-Z0-9_]+$/.test(error.message)
          ? error.message
          : "MODEL_INSTALL_FAILED";
      this.errors.set(model.id, code);
      throw new Error(code);
    } finally {
      this.progress = null;
      this.installingModel = null;
    }
  }
}
