import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { ModelManager } from "../src/inference/models.ts";
import { getModelManifest, MODEL_MANIFEST } from "../src/inference/manifest.ts";

const modelDirectory = resolve(process.argv[2] ?? "models");
const model = getModelManifest(process.argv[3] ?? MODEL_MANIFEST.id);
await mkdir(modelDirectory, { recursive: true });
const manager = new ModelManager({
  modelDirectory,
  nativeDirectory: resolve("native/resources"),
  selectedModelId: model.id,
});
let previous = -1;
await manager.download((progress) => {
  const bucket = Math.floor(progress * 10);
  if (bucket !== previous) {
    previous = bucket;
    console.log(`Model download: ${bucket * 10}%`);
  }
});
console.log(`Verified ${manager.status().model}: ${manager.modelPath}`);
