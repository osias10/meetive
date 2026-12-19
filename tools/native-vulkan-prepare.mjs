// Portable, workspace-local Vulkan build. No system compiler/SDK installation.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { unzipSync } from "fflate";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const work = join(root, "native", "vulkan-build");
const cache = join(work, "downloads");
await mkdir(cache, { recursive: true });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const inputs = {
  compiler: {
    name: "llvm-mingw-20250910-ucrt-x86_64.zip",
    url: "https://github.com/mstorsjo/llvm-mingw/releases/download/20250910/llvm-mingw-20250910-ucrt-x86_64.zip",
    sha256: "bd88084d7a3b95906fa295453399015a1fdd7b90a38baa8f78244bd234303737",
  },
  cmake: {
    name: "cmake-3.31.8-windows-x86_64.zip",
    url: "https://github.com/Kitware/CMake/releases/download/v3.31.8/cmake-3.31.8-windows-x86_64.zip",
    sha256: "81aa9964dbabd71fe02e7ec50472fd3ad56138c49944515ece9001efbff8d719",
  },
  ninja: {
    name: "ninja-win.zip",
    url: "https://github.com/ninja-build/ninja/releases/download/v1.13.1/ninja-win.zip",
    sha256: "26a40fa8595694dec2fad4911e62d29e10525d2133c9a4230b66397774ae25bf",
  },
  shaderc: {
    name: "shaderc-install.zip",
    url: "https://storage.googleapis.com/shaderc/artifacts/prod/graphics_shader_compiler/shaderc/windows-vs2022-amd64-release/continuous/48/20261001-205140/install.zip",
    sha256: "62615a97a79a708b07c4034b8d1ddf0f369ce0b91778a1f380256f77b1301182",
  },
  whisper: {
    name: "whisper-v1.9.2.zip",
    url: "https://codeload.github.com/ggml-org/whisper.cpp/zip/refs/tags/v1.9.2",
    sha256: "2aca1e1a8a8569968b4067a56a153abeabff41bca97d4f2e601fdc15325c3f25",
  },
  headers: {
    name: "vulkan-headers.zip",
    url: "https://codeload.github.com/KhronosGroup/Vulkan-Headers/zip/refs/tags/vulkan-sdk-1.4.328.1",
    sha256: "10eb0f4e22e08f4c6f8fdab77fd9162e4439625db6aff3ae1eb0e7ac67eb7c13",
  },
  loader: {
    name: "vulkan-loader.zip",
    url: "https://codeload.github.com/KhronosGroup/Vulkan-Loader/zip/refs/tags/vulkan-sdk-1.4.328.1",
    sha256: "ff21c6efe7f3aa8612d7e586a67e5a7c3cfdcac897d438d6526c76e7fb5b329f",
  },
  spirv: {
    name: "spirv-headers.zip",
    url: "https://codeload.github.com/KhronosGroup/SPIRV-Headers/zip/refs/tags/vulkan-sdk-1.4.328.1",
    sha256: "ddba9a5c22491ed9d6d7f37830628d0230cbadc58dd723755ae1bb49fbbfab58",
  },
};

async function prepare(key, input) {
  const path = join(cache, input.name);
  let data = existsSync(path) ? await readFile(path) : undefined;
  if (!data || (input.sha256 && sha(data) !== input.sha256)) {
    console.log(`Downloading ${key}: ${input.name}`);
    const response = await fetch(input.url, {
      signal: AbortSignal.timeout(300000),
    });
    if (!response.ok) throw new Error(`${key}: HTTP ${response.status}`);
    data = Buffer.from(await response.arrayBuffer());
    if (input.sha256 && sha(data) !== input.sha256)
      throw new Error(`${key}: SHA-256 mismatch`);
    await writeFile(path, data);
  }
  console.log(`${key}: ${data.length} bytes ${sha(data)}`);
  const directory = join(work, key);
  if (!existsSync(join(directory, ".extracted"))) {
    await mkdir(directory, { recursive: true });
    if (input.name.endsWith(".zip")) {
      const entries = unzipSync(data);
      for (const [name, value] of Object.entries(entries)) {
        if (name.endsWith("/")) continue;
        const target = resolve(directory, name);
        if (!target.startsWith(resolve(directory) + "\\"))
          throw new Error("Unsafe archive path");
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, value);
      }
    } else {
      const result = spawnSync("tar.exe", ["-xzf", path, "-C", directory], {
        stdio: "inherit",
        windowsHide: true,
      });
      if (result.status !== 0) throw new Error(`Cannot extract ${key}`);
    }
    await writeFile(join(directory, ".extracted"), sha(data));
  }
  return { ...input, bytes: data.length, sha256: sha(data), directory };
}
const artifacts = {};
for (const [key, input] of Object.entries(inputs))
  artifacts[key] = await prepare(key, input);
await writeFile(join(work, "inputs.json"), JSON.stringify(artifacts, null, 2));
console.log("Portable build inputs prepared.");

const slash = (path) => path.replaceAll("\\", "/");
const compilerRoot = join(work, "compiler", "llvm-mingw-20250910-ucrt-x86_64");
const compilerBin = join(compilerRoot, "bin");
const cmakeBin = join(work, "cmake", "cmake-3.31.8-windows-x86_64", "bin");
const cmake = join(cmakeBin, "cmake.exe");
const ninja = join(work, "ninja", "ninja.exe");
const prefix = join(work, "sdk");
const whisperSource = join(work, "whisper", "whisper.cpp-1.9.2");
const headersSource = join(
  work,
  "headers",
  "Vulkan-Headers-vulkan-sdk-1.4.328.1",
);
const spirvSource = join(work, "spirv", "SPIRV-Headers-vulkan-sdk-1.4.328.1");
const loaderSource = join(work, "loader", "Vulkan-Loader-vulkan-sdk-1.4.328.1");
const env = {
  ...process.env,
  PATH: [
    compilerBin,
    cmakeBin,
    join(work, "ninja"),
    join(root, "native", "resources"),
    process.env.PATH,
  ].join(";"),
  CC: join(compilerBin, "clang.exe"),
  CXX: join(compilerBin, "clang++.exe"),
};
function run(program, args, cwd = work) {
  const result = spawnSync(program, args, {
    cwd,
    env,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0)
    throw new Error(
      `Build command failed (${result.status}): ${program} ${args.join(" ")}`,
    );
}
const common = [
  "-G",
  "Ninja",
  `-DCMAKE_MAKE_PROGRAM=${slash(ninja)}`,
  "-DCMAKE_BUILD_TYPE=Release",
  `-DCMAKE_INSTALL_PREFIX=${slash(prefix)}`,
  `-DCMAKE_PREFIX_PATH=${slash(prefix)}`,
];
for (const [key, source] of [
  ["headers", headersSource],
  ["spirv", spirvSource],
]) {
  const build = join(work, `build-${key}`);
  run(cmake, [
    "-S",
    source,
    "-B",
    build,
    ...common,
    "-DBUILD_TESTING=OFF",
    "-DSPIRV_HEADERS_SKIP_EXAMPLES=ON",
  ]);
  run(cmake, ["--install", build]);
}
const loaderBuild = join(work, "build-loader");
run(cmake, [
  "-S",
  loaderSource,
  "-B",
  loaderBuild,
  ...common,
  "-DBUILD_TESTS=OFF",
  "-DLOADER_CODEGEN=OFF",
  "-DUSE_GAS=ON",
  "-DBUILD_WERROR=OFF",
]);
run(cmake, ["--build", loaderBuild, "--parallel", "4"]);
run(cmake, ["--install", loaderBuild]);

// Apply narrow checked patches to the pinned source, always starting from the
// archive bytes so reruns are idempotent. GPU initialization cannot become CPU
// inference silently: the application makes and displays that fallback itself.
const archiveEntries = unzipSync(
  await readFile(join(cache, inputs.whisper.name)),
);
function original(name) {
  const bytes = archiveEntries[`whisper.cpp-1.9.2/${name}`];
  if (!bytes) throw new Error(`Missing upstream source ${name}`);
  return Buffer.from(bytes).toString("utf8");
}
function replaceExactly(text, before, after) {
  if (text.split(before).length !== 2)
    throw new Error("Pinned source patch anchor changed");
  return text.replace(before, after);
}
async function writeChanged(path, content) {
  if (existsSync(path) && (await readFile(path, "utf8")) === content) return;
  await writeFile(path, content);
}
let whisper = original("src/whisper.cpp");
whisper = replaceExactly(
  whisper,
  "static buft_list_t make_buft_list(whisper_context_params & params) {",
  `extern "C" bool meetive_vk_identity(int index, char * uuid, size_t length, uint32_t * vendor);
static buft_list_t make_buft_list(whisper_context_params & params) {`,
);
whisper = replaceExactly(
  whisper,
  "    // Prio order: GPU -> CPU Extra -> CPU\n    buft_list_t buft_list;",
  `    // Prio order: GPU -> CPU Extra -> CPU
    buft_list_t buft_list;
    // The app passes the stable identity resolved by its device probe. Refuse
    // an ordinal that has changed after unplugging/reordering GPUs.
    if (params.use_gpu) {
        const char * expected = std::getenv("MEETIVE_VULKAN_DEVICE_UUID");
        if (expected != nullptr) {
            const std::string value(expected);
            bool valid = value.size() == 35 && value.compare(0, 3, "vk-") == 0;
            for (size_t i = 3; valid && i < value.size(); ++i) {
                valid = (value[i] >= '0' && value[i] <= '9') || (value[i] >= 'a' && value[i] <= 'f');
            }
            if (!valid) throw std::runtime_error("MEETIVE_GPU_DEVICE_CHANGED");
            char actual[80]{};
            uint32_t vendor = 0;
            bool matches = false;
            try {
                matches = meetive_vk_identity(params.gpu_device, actual, sizeof(actual), &vendor) && value == actual;
            } catch (...) {
                matches = false;
            }
            if (!matches) throw std::runtime_error("MEETIVE_GPU_DEVICE_CHANGED");
        }
    }`,
);
whisper = replaceExactly(
  whisper,
  "    ggml_backend_t backend_gpu = whisper_backend_init_gpu(params);",
  '    ggml_backend_t backend_gpu = whisper_backend_init_gpu(params);\n    if (params.use_gpu && !backend_gpu) throw std::runtime_error("MEETIVE_GPU_INITIALIZATION_FAILED");',
);
whisper = replaceExactly(
  whisper,
  "    // CPU Extra\n    auto * cpu_dev",
  '    if (params.use_gpu && buft_list.empty()) throw std::runtime_error("MEETIVE_GPU_NOT_AVAILABLE");\n\n    // CPU Extra\n    auto * cpu_dev',
);
const allocationAnchor =
  "        ggml_backend_buffer_t buf = ggml_backend_alloc_ctx_tensors_from_buft(ctx, buft);\n        if (buf) {\n            model.buffers";
if (whisper.split(allocationAnchor).length !== 3)
  throw new Error("Pinned allocation patch anchor changed");
whisper = whisper.replaceAll(
  allocationAnchor,
  '        ggml_backend_buffer_t buf = ggml_backend_alloc_ctx_tensors_from_buft(ctx, buft);\n        if (!buf) throw std::runtime_error("MEETIVE_MODEL_ALLOCATION_FAILED");\n        if (buf) {\n            model.buffers',
);
await writeChanged(join(whisperSource, "src", "whisper.cpp"), whisper);
let vulkan = original("ggml/src/ggml-vulkan/ggml-vulkan.cpp");
vulkan += `
// Meetive build extension: identity from the exact filtered backend device map.
extern "C" bool meetive_vk_identity(int index, char * uuid, size_t length, uint32_t * vendor) {
    ggml_vk_instance_init();
    if (index < 0 || static_cast<size_t>(index) >= vk_instance.device_indices.size() || length < 40) return false;
    auto device = vk_instance.instance.enumeratePhysicalDevices()[vk_instance.device_indices[index]];
    vk::PhysicalDeviceIDProperties identity{};
    vk::PhysicalDeviceProperties2 props{};
    props.pNext = &identity;
    device.getProperties2(&props);
    *vendor = props.properties.vendorID;
    std::snprintf(uuid, length, "vk-");
    bool nonzero = false;
    for (size_t i = 0; i < VK_UUID_SIZE; ++i) {
        std::snprintf(uuid + 3 + i * 2, length - 3 - i * 2, "%02x", identity.deviceUUID[i]);
        nonzero = nonzero || identity.deviceUUID[i] != 0;
    }
    if (!nonzero) return false; // never manufacture an unstable index identity
    return true;
}
`;
await writeChanged(
  join(whisperSource, "ggml", "src", "ggml-vulkan", "ggml-vulkan.cpp"),
  vulkan,
);
await writeChanged(
  join(whisperSource, "CMakeLists.txt"),
  original("CMakeLists.txt") +
    `\nadd_executable(meetive-gpu-probe "${slash(join(root, "native", "meetive-gpu-probe.cpp"))}")\ntarget_link_libraries(meetive-gpu-probe PRIVATE ggml-vulkan ggml-base)\n`,
);
const whisperBuild = join(work, "build-whisper");
run(cmake, [
  "-S",
  whisperSource,
  "-B",
  whisperBuild,
  ...common,
  "-DBUILD_SHARED_LIBS=OFF",
  "-DGGML_BACKEND_DL=OFF",
  "-DGGML_VULKAN=ON",
  "-DGGML_NATIVE=OFF",
  "-DGGML_OPENMP=OFF",
  "-DGGML_AVX=OFF",
  "-DGGML_AVX2=OFF",
  "-DGGML_FMA=OFF",
  "-DGGML_F16C=OFF",
  "-DWHISPER_BUILD_TESTS=OFF",
  "-DWHISPER_BUILD_SERVER=OFF",
  "-DWHISPER_CURL=OFF",
  "-DCMAKE_EXE_LINKER_FLAGS=-static",
  `-DVulkan_INCLUDE_DIR=${slash(join(prefix, "include"))}`,
  `-DVulkan_LIBRARY=${slash(join(prefix, "lib", "libvulkan-1.dll.a"))}`,
  `-DVulkan_GLSLC_EXECUTABLE=${slash(join(work, "shaderc", "install", "bin", "glslc.exe"))}`,
]);
run(cmake, [
  "--build",
  whisperBuild,
  "--target",
  "whisper-cli",
  "meetive-gpu-probe",
  "--parallel",
  "4",
]);
console.log("Vulkan runtime compiled.");

const destination = join(root, "native", "resources", "vulkan");
await mkdir(destination, { recursive: true });
for (const filename of ["whisper-cli.exe", "meetive-gpu-probe.exe"]) {
  await cp(join(whisperBuild, "bin", filename), join(destination, filename));
}
await cp(
  join(prefix, "bin", "vulkan-1.dll"),
  join(destination, "vulkan-1.dll"),
);
// Test from the final app-local layout, with the normal user environment rather
// than build-time PATH additions. This catches missing compiler runtime DLLs.
const probeCheck = spawnSync(join(destination, "meetive-gpu-probe.exe"), [], {
  cwd: destination,
  encoding: "utf8",
  windowsHide: true,
  timeout: 15000,
  maxBuffer: 65536,
});
if (
  probeCheck.error ||
  probeCheck.status !== 0 ||
  !Array.isArray(JSON.parse(probeCheck.stdout).devices)
)
  throw new Error("Bundled Vulkan probe smoke check failed");
const cliCheck = spawnSync(join(destination, "whisper-cli.exe"), ["--help"], {
  cwd: destination,
  encoding: "utf8",
  windowsHide: true,
  timeout: 15000,
  maxBuffer: 65536,
});
if (
  cliCheck.error ||
  cliCheck.status !== 0 ||
  !cliCheck.stderr.includes("--device")
)
  throw new Error("Bundled Vulkan CLI smoke check failed");
console.log(
  `Vulkan app-local smoke checks passed: ${probeCheck.stdout.trim()}`,
);
const notices = {
  "LICENSE-whisper.cpp.txt": join(whisperSource, "LICENSE"),
  "LICENSE-Vulkan-Loader.txt": join(loaderSource, "LICENSE.txt"),
  "LICENSE-Vulkan-Headers.md": join(headersSource, "LICENSE.md"),
  "LICENSE-SPIRV-Headers.txt": join(spirvSource, "LICENSE"),
  "LICENSE-LLVM.txt": join(compilerRoot, "LICENSE.TXT"),
  "LICENSE-MinGW-w64-runtime.txt": join(
    compilerRoot,
    "x86_64-w64-mingw32",
    "share",
    "mingw32",
    "COPYING.MinGW-w64-runtime.txt",
  ),
  "LICENSE-Winpthreads.txt": join(
    compilerRoot,
    "x86_64-w64-mingw32",
    "share",
    "mingw32",
    "COPYING.winpthreads.txt",
  ),
};
for (const [filename, source] of Object.entries(notices))
  await cp(source, join(destination, filename));
for (const filename of await readdir(join(headersSource, "LICENSES")))
  await cp(
    join(headersSource, "LICENSES", filename),
    join(destination, `LICENSE-Vulkan-Headers-${filename}`),
  );
for (const filename of await readdir(join(spirvSource, "LICENSES")))
  await cp(
    join(spirvSource, "LICENSES", filename),
    join(destination, `LICENSE-SPIRV-Headers-${filename}`),
  );
const jsonHeader = await readFile(
  join(loaderSource, "loader", "cJSON.h"),
  "utf8",
);
const directoryHeader = await readFile(
  join(loaderSource, "loader", "dirent_on_windows.h"),
  "utf8",
);
const vorbis = original("examples/stb_vorbis.c");
const miniaudio = original("examples/miniaudio.h");
await writeFile(
  join(destination, "LICENSE-Bundled-dependencies.txt"),
  [
    "cJSON (Vulkan Loader):",
    jsonHeader.slice(0, jsonHeader.indexOf("*/") + 2),
    "dirent_on_windows (Vulkan Loader):",
    directoryHeader.slice(
      directoryHeader.lastIndexOf("/*"),
      directoryHeader.lastIndexOf("*/") + 2,
    ),
    "stb_vorbis (whisper-cli):",
    vorbis.slice(vorbis.lastIndexOf("/*")),
    "miniaudio (whisper-cli):",
    miniaudio.slice(miniaudio.lastIndexOf("/*")),
  ].join("\n\n"),
);
await writeFile(
  join(destination, "BUILD-NOTICE.txt"),
  `Meetive Windows x64 Vulkan inference runtime\n\nBuilt from whisper.cpp v1.9.2 with Vulkan, static LLVM-MinGW C++ runtimes and an app-local Khronos Vulkan Loader. GPU drivers are supplied by the operating system/vendor and are not included.\n\nMeetive patches reject missing GPU, GPU initialization failure and model-buffer allocation failure instead of silently completing on CPU. The application owns any visible CPU fallback. A tiny backend extension exposes device UUID and vendor from the same filtered device ordering used by whisper-cli --device. The application supplies MEETIVE_VULKAN_DEVICE_UUID per process; the native runtime validates its format and checks the selected device UUID before allocating model buffers, rejecting stale ordinals with MEETIVE_GPU_DEVICE_CHANGED. The variable is optional only for direct command-line smoke checks. CPU operation remains available only when explicitly passing --no-gpu; the application uses its separate CPU runtime.\n\nThe probe does not load meeting data or models. Compilation, no-GPU discovery and fail-closed behavior are tested here. Actual Intel/NVIDIA GPU execution and latency require tests on those GPUs.\n\nSource modifications and build recipe: tools/native-vulkan-prepare.mjs, native/meetive-gpu-probe.cpp.\n`,
);
const provenance = {
  backend: "vulkan",
  engine: "whisper.cpp",
  version: "v1.9.2",
  architecture: "windows-x64",
  build_revision: "meetive-vulkan-2",
  compiler: "LLVM-MinGW 20250910 / clang 21.1.1 / UCRT",
  cmake: "3.31.8",
  ninja: "1.13.1",
  vulkan_headers_loader: "1.4.328.1",
  shaderc: "20261001-205140 / v2026.5-dev v2026.4-15-gba3e587",
  inputs: Object.fromEntries(
    Object.entries(artifacts).map(([key, { directory, ...artifact }]) => [
      key,
      artifact,
    ]),
  ),
  patched_sources: {
    "src/whisper.cpp": sha(Buffer.from(whisper)),
    "ggml/src/ggml-vulkan/ggml-vulkan.cpp": sha(Buffer.from(vulkan)),
    "native/meetive-gpu-probe.cpp": sha(
      await readFile(join(root, "native", "meetive-gpu-probe.cpp")),
    ),
  },
  static_runtime: true,
  gpu_fallback: "fail-closed; application-managed CPU fallback",
};
await writeFile(
  join(destination, "artifact.json"),
  JSON.stringify(provenance, null, 2) + "\n",
);
const files = {};
for (const filename of (await readdir(destination)).sort()) {
  const bytes = await readFile(join(destination, filename));
  files[filename] = { bytes: bytes.length, sha256: sha(bytes) };
}
const manifest = {
  version: "v1.9.2",
  backend: "vulkan",
  executable: "whisper-cli.exe",
  probe: "meetive-gpu-probe.exe",
  source: {
    url: inputs.whisper.url,
    sha256: inputs.whisper.sha256,
    build_revision: provenance.build_revision,
  },
  files,
};
await writeFile(
  join(root, "src", "inference", "gpu-manifest.ts"),
  `/** Built by tools/native-vulkan-prepare.mjs from pinned official sources. */\nexport const GPU_MANIFEST = Object.freeze(${JSON.stringify(manifest, null, 2)});\n`,
);
console.log(
  `Prepared verified Vulkan runtime: ${Object.keys(files).length} files.`,
);
