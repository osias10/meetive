# Windows local speech recognition

`node tools/native-prepare.mjs` downloads the official Windows x64 CPU runtime,
verifies the pinned release SHA-256 and size, and installs the CLI and backend
DLLs into `native/resources`. Electron Builder copies this directory into the
installer. End users do not install Python, CMake, or CUDA.

The preparation tool also verifies Microsoft's pinned VCLibs Desktop package
and places its release C++ runtime DLLs beside the CLI. It does not modify
System32 or require administrator installation. See `NOTICE-Microsoft-runtime.txt`
for the redistribution terms and the obligation to ship runtime security updates.

The pinned artifacts and source URLs are in `src/inference/manifest.ts`.
`whisper.cpp v1.9.2` was selected because it publishes the Windows binary artifact.
The model catalog offers five multilingual CPU/GPU models from the official
whisper.cpp model repository at fixed commit
`5359861c739e955e79d9a303bcbc70fb988958b1`. All support Korean; English-only `.en`
models are deliberately excluded.

| Selection | Model ID | Download bytes | PC selection guidance |
| --- | --- | ---: | --- |
| Light | `whisper-tiny-q5_1` | 32,152,673 | Start here on low-power CPUs / 4 GB RAM PCs |
| Balanced | `whisper-base-q5_1` | 59,707,625 | Start here on general-purpose / 8 GB RAM PCs |
| Quality | `whisper-small-q5_1` | 190,085,487 | Consider on CPUs with headroom / 16 GB RAM PCs |
| Higher quality | `whisper-medium-q5_0` | 539,212,467 | Test on a GPU or a CPU with substantial headroom |
| Large v3 Turbo | `whisper-large-v3-turbo-q5_0` | 574,041,195 | Test on a GPU; shared memory and driver support affect speed |

RAM figures describe PC selection guidance, not measured minimums or a real-time
guarantee. CPU generation, concurrent applications, and speech complexity affect
throughput and accuracy. Smaller models may need more Korean/name/number
correction. The previous Small default and file remain valid for existing
installations. Changing the selected model never removes installed model files.

Install the model from the app's model download/import controls, or run
`node tools/model-download.mjs <model-directory> [model-id]` for development;
omitting the model ID keeps the existing Small default. Example:
`node tools/model-download.mjs models whisper-base-q5_1`. Download and import
install only the requested model and do not change the app's selected model.
Select an installed profile explicitly in settings. Import accepts the exact
pinned file for that profile and verifies both file size and SHA-256. A failed
or interrupted transfer keeps previous files intact and removes its partial
file. Only one installation can run at a time. Model files are not included in
meeting export bundles. The release manifest lists the whole catalog in
`cpu_models`, retaining `cpu_model` for the legacy default.

The runtime also bundles `whisper-vad-speech-segments.exe` from v1.9.2 and the
Silero v6.2.0 model (`ggml-silero-v6.2.0.bin`, 885,098 bytes). The pinned model
revision, SHA-256, and MIT license are in `VAD_MANIFEST`; preparation, app readiness,
and packaging verify the detector and model. No extra model download is required
in the app. Speech detection uses threshold 0.35, minimum speech 100 ms, minimum
silence 200 ms, and 150 ms padding. Helper timestamps are centiseconds and are
converted to sample ranges in the unchanged input. Failure or cancellation is
an error, never a successful silent result.

`LocalTranscriber` writes each bounded PCM request as a temporary WAV on the PC
and runs the detector. If no speech intersects the job's owned range, the job
completes with empty segments without running Whisper. Otherwise, only long
leading/trailing silence of at least one second is cropped from the inference WAV, retaining an extra
200 ms of context and all internal pauses. Output offsets are restored to the
original sample timeline. The archived recording and caller's PCM are unchanged.

The transcriber launches `whisper-cli.exe` without a shell and with
`--language ko`. CPU requests add `--no-gpu`; Vulkan requests add `--device`
with the selected backend index. Final decoding uses beam 5 and preview uses beam 1;
both use best-of 1, temperature 0, and no temperature fallback. No caption words
are blacklisted: spoken thanks and closing remarks remain valid speech. The
child has a hidden window and its stdout/stderr are
discarded because they can contain recognized speech. WAV/JSON files are deleted
after completion/failure. Original audio remains in the local meeting archive.
Use a temporary directory inside the user's local application data directory;
after an unclean shutdown, remove abandoned request directories at startup once
the prior process has exited.

The first implementation reloads the model for each bounded request. No
latency/throughput guarantee is made for arbitrary Windows
hardware. CPU thread count is limited to leave headroom for recording. Backlog
must stay in the durable local work queue, not in an unbounded in-memory queue.
The native runtime selects a CPU backend DLL appropriate for the machine.

JSON offsets are converted from milliseconds to absolute 16 kHz sample indexes.
Clearly outside context is excluded. Reliable crossing token intervals retain
complete whitespace-delimited words, including Korean subword pieces. Missing,
zero-duration, or inconsistent token times preserve the overlapping phrase for
review. This may retain a repeated edge word rather than silently lose it.
Token alignment is approximate and
must not be presented as an exact word boundary. The model, original text,
revision, and timing precision remain available for review.

The CPU smoke tool accepts a model ID:
`node tools/native-smoke.mjs input.wav models whisper-tiny-q5_1`.
On this development PC, Tiny and Base were downloaded from the pinned URLs,
verified, imported into separate directories, reloaded after manager restart,
and used for real CPU inference on a 9.47-second synthetic Korean WAV. This
checks compatibility and installation, not real-meeting quality or sustained
performance. The run report is `.test-data/model-profile-validation/report.json`.

Source/license: [whisper.cpp v1.9.2](https://github.com/ggml-org/whisper.cpp/tree/v1.9.2) (MIT).
Model metadata: [official model repository at the pinned revision](https://huggingface.co/ggerganov/whisper.cpp/tree/5359861c739e955e79d9a303bcbc70fb988958b1) (MIT).

## Vulkan runtime and device selection

`node tools/native-vulkan-prepare.mjs` builds the pinned whisper.cpp v1.9.2
source using verified portable build tools under this workspace. It requires
network access on its first run; end users need neither these tools nor a
Vulkan SDK. Intel/NVIDIA Vulkan support comes from the installed graphics driver.
Build inputs, hashes and patches are recorded in the recipe and the shipped
`vulkan/artifact.json`; no system compiler installation is performed.

The app ships a separate `native/vulkan/whisper-cli.exe`, a discovery helper,
and the app-local Khronos Vulkan Loader. LLVM-MinGW C++ runtimes are linked
statically. Notices are included beside these files. `GPU_MANIFEST` fixes the
size and SHA-256 of every shipped GPU file; preparation, packaging and device
discovery verify them. CPU inference and Silero continue to use the separate
CPU runtime; the GPU runner passes their VAD paths explicitly.

`meetive-gpu-probe.exe` returns devices from the exact filtered ggml Vulkan
backend ordering used by CLI `--device`. It adds the physical-device UUID for
stable saved selection, plus name, vendor and memory. It does not load models
or meeting content. Automatic selection uses the first available backend device;
it is not a measured fastest-device recommendation. Missing devices, invalid
runtime files and discovery failures leave CPU processing available with a
visible reason.

Each GPU child receives the selected UUID in `MEETIVE_VULKAN_DEVICE_UUID`.
The native runtime verifies its format and compares it with the current selected
device before model allocation. A stale ordinal after GPU removal/reordering is
rejected rather than running on a different GPU. CPU children remove the value.

The pinned source patches reject missing GPUs, GPU initialization failure and
model-buffer allocation failure instead of silently completing whole-model CPU
inference. The app retries a failed GPU inference once on CPU with the same
model, PCM and job generation, and reports CPU as the actual backend. It does
not switch to a server or a smaller model. Cancellation and VAD errors do not
trigger this retry. The failed GPU remains disabled until a device refresh,
reselection or model change; normal recording is preserved.

The settings diagnostic runs the real inference path on the bundled synthetic
Korean `diagnostic-ko.wav` (9.47 seconds, size/SHA-256 verified), never on user
audio. It reports the actual backend, recognized text, total processing time
and processing/audio ratio including model loading, VAD and any CPU retry.
One sample does not prove meeting accuracy or sustained real-time performance.
Model/device mutations and recording start are blocked during the diagnostic.

The no-GPU VM verified discovery, app-local DLL loading and rejection of absent
or invalid GPU indexes. Medium/Turbo were also verified with real CPU inference.
Actual Intel/NVIDIA inference, driver compatibility and speed still need target
hardware; see `docs/verification.md`.
