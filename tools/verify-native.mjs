import { existsSync } from "node:fs";
import { verifyFileSync } from "../src/inference/models.ts";
import { NATIVE_MANIFEST, VAD_MANIFEST } from "../src/inference/manifest.ts";
import { GPU_MANIFEST } from "../src/inference/gpu-manifest.ts";
import { DIAGNOSTIC_MANIFEST } from "../src/inference/diagnostic.ts";
if (
  !verifyFileSync("native/resources/whisper-cli.exe", {
    bytes: 479232,
    sha256: NATIVE_MANIFEST.executableSha256,
  }) ||
  !verifyFileSync("native/resources/" + NATIVE_MANIFEST.vadExecutable, {
    bytes: NATIVE_MANIFEST.vadExecutableBytes,
    sha256: NATIVE_MANIFEST.vadExecutableSha256,
  }) ||
  !verifyFileSync("native/resources/" + VAD_MANIFEST.filename, VAD_MANIFEST) ||
  !verifyFileSync("native/resources/LICENSE-silero-vad.txt", {
    bytes: VAD_MANIFEST.licenseBytes,
    sha256: VAD_MANIFEST.licenseSha256,
  }) ||
  ![
    "ggml.dll",
    "ggml-base.dll",
    "whisper.dll",
    "ggml-cpu-x64.dll",
    "msvcp140.dll",
    "vcruntime140.dll",
    "LICENSE-whisper.cpp.txt",
    "NOTICE-Microsoft-runtime.txt",
  ].every((file) => existsSync("native/resources/" + file))
) {
  throw new Error(
    "Prepare the verified CPU runtime before packaging: node tools/native-prepare.mjs",
  );
}
console.log(
  "Verified Windows CPU runtime, Silero VAD model/helper and redistribution notices.",
);
if (
  !verifyFileSync(
    "native/resources/" + DIAGNOSTIC_MANIFEST.filename,
    DIAGNOSTIC_MANIFEST,
  )
)
  throw new Error(
    "Prepare the verified synthetic diagnostic fixture before packaging.",
  );
if (
  !Object.keys(GPU_MANIFEST.files).length ||
  !Object.entries(GPU_MANIFEST.files).every(([name, digest]) =>
    verifyFileSync("native/resources/vulkan/" + name, digest),
  )
)
  throw new Error(
    "Prepare the verified Vulkan runtime before packaging: node tools/native-vulkan-prepare.mjs",
  );
console.log(
  "Verified bundled Vulkan runtime and synthetic diagnostic fixture.",
);
