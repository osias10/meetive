import {
  createReadStream,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  MODEL_MANIFEST,
  MODEL_CATALOG,
  NATIVE_MANIFEST,
  VCRT_MANIFEST,
  VAD_MANIFEST,
} from "../src/inference/manifest.ts";
import { GPU_MANIFEST } from "../src/inference/gpu-manifest.ts";
import { DIAGNOSTIC_MANIFEST } from "../src/inference/diagnostic.ts";
async function artifact(path) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return { bytes: statSync(path).size, sha256: hash.digest("hex") };
}
const packageInfo = JSON.parse(readFileSync("package.json", "utf8"));
const filename = "Meetive Setup " + packageInfo.version + ".exe";
const nativeFiles = {};
async function collectNative(directory, prefix = "") {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const name = prefix + entry.name;
    if (entry.isDirectory())
      await collectNative(join(directory, entry.name), name + "/");
    else nativeFiles[name] = await artifact(join(directory, entry.name));
  }
}
await collectNative("release/win-unpacked/resources/native");
const manifest = {
  product: "Meetive",
  version: packageInfo.version,
  generated_at: new Date().toISOString(),
  platform: "win32-x64",
  installer: {
    filename,
    ...(await artifact(join("release", filename))),
    code_signed: false,
  },
  app_archive: await artifact("release/win-unpacked/resources/app.asar"),
  electron: packageInfo.devDependencies.electron,
  cpu_engine: NATIVE_MANIFEST,
  cpu_model: MODEL_MANIFEST,
  cpu_models: MODEL_CATALOG,
  vad_model: VAD_MANIFEST,
  gpu_engine: GPU_MANIFEST,
  local_diagnostic: DIAGNOSTIC_MANIFEST,
  microsoft_runtime: VCRT_MANIFEST,
  native_files: nativeFiles,
  server_acceptance:
    "Docker/GPU/model compatibility and performance require target-host validation; see deploy/README.md",
};
writeFileSync(
  "release/release-manifest.json",
  JSON.stringify(manifest, null, 2) + "\n",
);
console.log("Wrote release/release-manifest.json");
