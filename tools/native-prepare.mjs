import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import {
  NATIVE_MANIFEST,
  VCRT_MANIFEST,
  VAD_MANIFEST,
} from "../src/inference/manifest.ts";
import { DIAGNOSTIC_MANIFEST } from "../src/inference/diagnostic.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = join(root, "native", "downloads");
const destination = join(root, "native", "resources");
await mkdir(cache, { recursive: true });
await mkdir(destination, { recursive: true });
const archive = join(cache, NATIVE_MANIFEST.filename);
function verified(data) {
  return (
    data.length === NATIVE_MANIFEST.bytes &&
    createHash("sha256").update(data).digest("hex") === NATIVE_MANIFEST.sha256
  );
}
let content;
try {
  content = await readFile(archive);
} catch {
  /* Fetch on first setup. */
}
if (!content || !verified(content)) {
  const response = await fetch(NATIVE_MANIFEST.url, {
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok)
    throw new Error(`Native download failed: HTTP ${response.status}`);
  content = Buffer.from(await response.arrayBuffer());
  if (!verified(content))
    throw new Error("Native download failed SHA-256/size verification");
  await writeFile(archive, content);
}
const files = unzipSync(content);
let installed = 0;
for (const [name, bytes] of Object.entries(files)) {
  // Only known release filenames are extracted; no arbitrary archive paths are used.
  if (
    !/^Release\/(?:whisper-cli\.exe|whisper-vad-speech-segments\.exe|(?:ggml(?:-[a-z0-9-]+)?|whisper)\.dll)$/.test(
      name,
    )
  )
    continue;
  await writeFile(join(destination, name.slice("Release/".length)), bytes);
  installed += 1;
}
if (!installed || !verified(content)) throw new Error("Invalid native archive");
const vadExecutable = files[`Release/${NATIVE_MANIFEST.vadExecutable}`];
if (
  !vadExecutable ||
  vadExecutable.length !== NATIVE_MANIFEST.vadExecutableBytes ||
  createHash("sha256").update(vadExecutable).digest("hex") !==
    NATIVE_MANIFEST.vadExecutableSha256
)
  throw new Error(
    "Missing or invalid VAD executable in the verified native archive",
  );
await writeFile(
  join(destination, "LICENSE-whisper.cpp.txt"),
  await readFile(join(root, "native", "LICENSE-whisper.cpp.txt")),
);
const runtimePath = join(cache, VCRT_MANIFEST.filename);
let runtime;
try {
  runtime = await readFile(runtimePath);
} catch {
  /* Fetch on first setup. */
}
const verifyRuntime = (bytes) =>
  bytes.length === VCRT_MANIFEST.bytes &&
  createHash("sha256").update(bytes).digest("hex") === VCRT_MANIFEST.sha256;
if (!runtime || !verifyRuntime(runtime)) {
  const response = await fetch(VCRT_MANIFEST.url, {
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok)
    throw new Error(
      `Microsoft runtime download failed: HTTP ${response.status}`,
    );
  runtime = Buffer.from(await response.arrayBuffer());
  if (!verifyRuntime(runtime))
    throw new Error("Microsoft runtime SHA-256/size mismatch");
  await writeFile(runtimePath, runtime);
}
const runtimeFiles = unzipSync(runtime);
const requiredRuntime = [
  "msvcp140.dll",
  "msvcp140_1.dll",
  "msvcp140_2.dll",
  "msvcp140_atomic_wait.dll",
  "msvcp140_codecvt_ids.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
  "concrt140.dll",
];
for (const filename of requiredRuntime) {
  if (!runtimeFiles[filename])
    throw new Error(`Missing Microsoft runtime component: ${filename}`);
  await writeFile(join(destination, filename), runtimeFiles[filename]);
}
await writeFile(
  join(destination, "NOTICE-Microsoft-runtime.txt"),
  await readFile(join(root, "native", "NOTICE-Microsoft-runtime.txt")),
);
async function prepareVadArtifact(filename, url, bytes, sha256) {
  const path = join(cache, filename);
  const valid = (data) =>
    data?.length === bytes &&
    createHash("sha256").update(data).digest("hex") === sha256;
  let data;
  try {
    data = await readFile(path);
  } catch {
    /* First installation. */
  }
  if (!valid(data)) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok)
      throw new Error(`VAD artifact download failed: HTTP ${response.status}`);
    data = Buffer.from(await response.arrayBuffer());
    if (!valid(data)) throw new Error("VAD artifact SHA-256/size mismatch");
    await writeFile(path, data);
  }
  await writeFile(join(destination, filename), data);
}
await prepareVadArtifact(
  VAD_MANIFEST.filename,
  VAD_MANIFEST.url,
  VAD_MANIFEST.bytes,
  VAD_MANIFEST.sha256,
);
await prepareVadArtifact(
  "LICENSE-silero-vad.txt",
  VAD_MANIFEST.licenseUrl,
  VAD_MANIFEST.licenseBytes,
  VAD_MANIFEST.licenseSha256,
);
await writeFile(
  join(destination, "artifact.json"),
  `${JSON.stringify({ whisper: NATIVE_MANIFEST, vad_model: VAD_MANIFEST, microsoft_runtime: VCRT_MANIFEST }, null, 2)}\n`,
);
const diagnostic = await readFile(
  join(root, "native", DIAGNOSTIC_MANIFEST.filename),
);
if (
  diagnostic.length !== DIAGNOSTIC_MANIFEST.bytes ||
  createHash("sha256").update(diagnostic).digest("hex") !==
    DIAGNOSTIC_MANIFEST.sha256
)
  throw new Error("Synthetic diagnostic fixture SHA-256/size mismatch");
await writeFile(join(destination, DIAGNOSTIC_MANIFEST.filename), diagnostic);
console.log(
  `Prepared ${NATIVE_MANIFEST.engine} ${NATIVE_MANIFEST.version}: ${installed} verified Windows CPU runtime files.`,
);
console.log(
  `Prepared ${requiredRuntime.length} Microsoft Visual C++ runtime DLLs (${VCRT_MANIFEST.version}) app-locally.`,
);
console.log(
  `Prepared verified ${VAD_MANIFEST.id} speech detector/model and MIT license (${VAD_MANIFEST.bytes} bytes).`,
);
