import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import {
  MODEL_CATALOG,
  MODEL_MANIFEST,
  getModelManifest,
} from "../src/inference/manifest.ts";
import {
  ModelManager,
  installVerifiedArtifact,
} from "../src/inference/models.ts";
import { normalizeWhisperJson } from "../src/inference/local.ts";
import type { SttRequest } from "../src/shared/contracts.ts";

test("model selection preserves legacy small defaults and reports each installed file independently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-profiles-"));
  try {
    const [tiny, base, small] = MODEL_CATALOG;
    await writeFile(join(directory, base.filename), "corrupted base download");
    const manager = new ModelManager({
      modelDirectory: directory,
      nativeDirectory: directory,
    });
    assert.equal(manager.manifest.id, MODEL_MANIFEST.id);
    assert.equal(manager.modelPath, join(directory, small.filename));
    assert.equal(manager.status().profiles.length, MODEL_CATALOG.length);
    assert.equal(
      manager.status().profiles.find((model) => model.id === base.id)?.error,
      "MODEL_CHECKSUM_MISMATCH",
    );
    assert.equal(
      manager.status().profiles.find((model) => model.id === small.id)?.error,
      null,
    );

    manager.select(tiny.id);
    assert.equal(manager.modelPath, join(directory, tiny.filename));
    assert.equal(manager.status().selected_model_id, tiny.id);
    assert.equal(manager.status().installed, false);
    assert.equal(manager.status().ready, false);
    assert.equal(
      manager.status().profiles.filter((profile) => profile.selected).length,
      1,
    );
    assert.throws(
      () => manager.select("../../external-file"),
      /INVALID_LOCAL_MODEL/,
    );
    assert.equal(manager.manifest.id, tiny.id);

    const restored = new ModelManager({
      modelDirectory: directory,
      nativeDirectory: directory,
      selectedModelId: base.id,
    });
    assert.equal(restored.manifest.id, base.id);
    assert.equal(restored.status().error, "MODEL_CHECKSUM_MISMATCH");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("larger multilingual profiles retain independent selection and reject mismatched offline files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-larger-profiles-"));
  const source = join(directory, "incorrect-offline-model.bin");
  try {
    await writeFile(source, "wrong model contents");
    const models = [
      getModelManifest("whisper-medium-q5_0"),
      getModelManifest("whisper-large-v3-turbo-q5_0"),
    ];
    assert.equal(MODEL_MANIFEST.id, "whisper-small-q5_1");
    assert.equal(MODEL_MANIFEST.filename, "ggml-small-q5_1.bin");
    for (const model of models) {
      const path = join(directory, model.filename);
      await writeFile(path, "previous model contents");
      const manager = new ModelManager({
        modelDirectory: directory,
        nativeDirectory: directory,
        selectedModelId: model.id,
      });
      assert.equal(manager.modelPath, path);
      assert.equal(manager.status().selected_model_id, model.id);
      assert.equal(manager.status().ready, false);
      assert.equal(
        manager.status().profiles.filter((profile) => profile.selected).length,
        1,
      );
      await assert.rejects(
        manager.import(source, undefined, model.id),
        /MODEL_CHECKSUM_MISMATCH/,
      );
      assert.equal(await readFile(path, "utf8"), "previous model contents");
      assert.equal(manager.status().selected_model_id, model.id);
      assert.equal(
        manager.status().profiles.find((profile) => profile.id === model.id)
          ?.installed,
        false,
      );
      assert.equal(
        (await readdir(directory)).some((filename) =>
          filename.endsWith(".part"),
        ),
        false,
      );
      manager.select(MODEL_MANIFEST.id);
      assert.equal(manager.modelPath, join(directory, MODEL_MANIFEST.filename));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("only the requested profile is downloaded and concurrent installation or selection is rejected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-profile-download-"));
  const previousFetch = globalThis.fetch;
  let release!: (response: Response) => void;
  let requestedUrl: string | undefined;
  const responsePromise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return responsePromise;
  };
  const manager = new ModelManager({
    modelDirectory: directory,
    nativeDirectory: directory,
  });
  const [tiny, base] = MODEL_CATALOG;
  const pending = manager.download(undefined, undefined, base.id);
  const rejected = assert.rejects(pending, /MODEL_CHECKSUM_MISMATCH/);
  try {
    assert.equal(manager.status().installing_model, base.id);
    assert.equal(
      manager.status().profiles.find((model) => model.id === base.id)?.progress,
      0,
    );
    assert.equal(
      manager.status().profiles.find((model) => model.id === tiny.id)?.progress,
      null,
    );
    assert.throws(() => manager.select(tiny.id), /MODEL_INSTALL_IN_PROGRESS/);
    await assert.rejects(
      manager.download(undefined, undefined, tiny.id),
      /MODEL_INSTALL_IN_PROGRESS/,
    );
    await assert.rejects(
      manager.import(join(directory, "unused.bin")),
      /MODEL_INSTALL_IN_PROGRESS/,
    );
    release(new Response("not a model", { status: 200 }));
    await rejected;
    assert.equal(requestedUrl, base.url);
    assert.equal(manager.status().selected_model_id, MODEL_MANIFEST.id);
    assert.equal(manager.status().installing_model, null);
    assert.equal(manager.status().progress, null);
    assert.equal(
      manager.status().profiles.find((model) => model.id === base.id)?.error,
      "MODEL_CHECKSUM_MISMATCH",
    );
    assert.equal(
      manager.status().profiles.find((model) => model.id === MODEL_MANIFEST.id)
        ?.error,
      null,
    );
    assert.deepEqual(await readdir(directory), []);
  } finally {
    release(new Response("cancel cleanup", { status: 503 }));
    await rejected;
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("offline import uses the chosen profile checksum and preserves a previous file on mismatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-profile-import-"));
  const [tiny, base] = MODEL_CATALOG;
  const oldPath = join(directory, tiny.filename);
  const sourcePath = join(directory, "import.bin");
  try {
    await writeFile(oldPath, "previous file");
    await writeFile(sourcePath, "incorrect file");
    const manager = new ModelManager({
      modelDirectory: directory,
      nativeDirectory: directory,
      selectedModelId: base.id,
    });
    await assert.rejects(
      manager.import(sourcePath, undefined, tiny.id),
      /MODEL_CHECKSUM_MISMATCH/,
    );
    assert.equal(await readFile(oldPath, "utf8"), "previous file");
    assert.equal(manager.status().selected_model_id, base.id);
    assert.equal(
      manager.status().profiles.find((model) => model.id === tiny.id)
        ?.installed,
      false,
    );
    assert.equal(
      (await readdir(directory)).some((name) => name.endsWith(".part")),
      false,
    );
    await assert.rejects(
      manager.import(sourcePath, undefined, "ggml-tiny.en.bin"),
      /INVALID_LOCAL_MODEL/,
    );
    await assert.rejects(
      manager.download(undefined, undefined, "untrusted-model"),
      /INVALID_LOCAL_MODEL/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("oversized and interrupted artifact downloads never replace the previous model", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "meetive-artifact-boundaries-"),
  );
  const destination = join(directory, "model.bin");
  const expected = {
    bytes: 4,
    sha256: createHash("sha256").update("good").digest("hex"),
  };
  try {
    await writeFile(destination, "prior");
    await assert.rejects(
      installVerifiedArtifact(
        Readable.from([Buffer.from("oversize")]),
        destination,
        expected,
      ),
      /MODEL_SIZE_MISMATCH/,
    );
    const controller = new AbortController();
    const stream = new PassThrough();
    const pending = installVerifiedArtifact(
      stream,
      destination,
      expected,
      undefined,
      controller.signal,
    );
    const rejected = assert.rejects(pending, /abort/i);
    stream.write("go");
    controller.abort();
    await rejected;
    assert.equal(await readFile(destination, "utf8"), "prior");
    assert.deepEqual(await readdir(directory), ["model.bin"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local STT records the actual selected model and immutable revision", () => {
  const request: SttRequest = {
    type: "start",
    job_id: "job",
    attempt_generation: 1,
    stream_id: "stream",
    purpose: "final",
    sample_rate: 16000,
    input_start_sample: 0,
    owned_start_sample: 0,
    owned_end_sample: 16000,
    sample_count: 16000,
    language: "ko",
    glossary: [],
  };
  for (const model of MODEL_CATALOG) {
    const result = normalizeWhisperJson(
      { transcription: [{ text: "한국어", offsets: { from: 0, to: 500 } }] },
      request,
      model,
    );
    assert.equal(result.model_info.model, model.id);
    assert.equal(result.model_info.revision, model.revision);
    assert.equal(getModelManifest(model.id), model);
    assert.match(
      model.url,
      new RegExp(
        `/resolve/${model.revision}/${model.filename.replaceAll(".", "\\.")}$`,
      ),
    );
    assert.equal(model.filename.includes(".en"), false);
  }
});
