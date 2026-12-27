import { parentPort, workerData } from "node:worker_threads";
import {
  mkdirSync,
  readdirSync,
  existsSync,
  writeFileSync,
  openSync,
  closeSync,
  fsyncSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { MeetingStore, UnreadableAudioError } from "./store.ts";
import { wavHeader, writeAll } from "./audio.ts";
import { ProcessingTracker } from "./progress.ts";
import { exportBundle, importBundle } from "./bundle.ts";
import { RemoteTranscriber, SummaryClient } from "../inference/provider.ts";
import { LiveCaptions } from "../inference/live.ts";
import { SummaryInferenceError, VllmSummaryClient } from "../inference/vllm.ts";
import { WhisperApiTranscriber } from "../inference/whisper-api.ts";
import {
  isWhisperErrorCode,
  whisperConnectionError,
} from "../shared/whisper-errors.ts";
import { ModelManager } from "../inference/models.ts";
import {
  LocalComputeManager,
  normalizeLocalCompute,
} from "../inference/compute.ts";
import { runLocalRecognition } from "../inference/local-runner.ts";
import { loadDiagnosticPcm } from "../inference/diagnostic.ts";
import {
  isSummaryIntervalSeconds,
  normalizeSummaryInterval,
} from "../shared/summary-settings.ts";
import { summaryConnectionError, summaryStoppedText } from "../shared/summary-errors.ts";
import { sttErrorText } from "../shared/stt-errors.ts";
import {
  renderMinutesHtml,
  renderPrintDocument,
  renderTranscriptHtml,
} from "../shared/minutes-document.ts";
import type {
  AppState,
  AppEvent,
  CreateMeetingInput,
  ClientSettings,
  Meeting,
  SttMode,
  LocalDiagnostic,
} from "../shared/contracts.ts";
import { STT_MODES } from "../shared/contracts.ts";

const config = workerData as {
  appVersion?: string;
  dataDirectory: string;
  storageDirectory: string;
  storageRoots: string[];
  nativeDirectory: string;
  serverUrl: string;
  apiKey: string;
  lastSttMode: SttMode;
  localModelId?: string;
  localCompute?: string;
  summaryIntervalSeconds?: number;
  summaryProvider?: "meetive" | "vllm";
  vllmUrl?: string;
  vllmApiKey?: string;
  vllmModel?: string;
  whisperUrl?: string;
  whisperApiKey?: string;
  whisperModel?: string;
  whisperPreview?: boolean;
};
config.summaryIntervalSeconds = normalizeSummaryInterval(
  config.summaryIntervalSeconds,
);
config.summaryProvider = config.summaryProvider === "vllm" ? "vllm" : "meetive";
config.vllmUrl ??= "";
config.vllmApiKey ??= "";
config.vllmModel ??= "";
config.whisperUrl ??= "";
config.whisperApiKey ??= "";
config.whisperModel ??= "";
config.whisperPreview = config.whisperPreview === true;
config.localCompute = normalizeLocalCompute(config.localCompute);
let summarySettingsGeneration = 0;
/** Oldest meeting first: loaded in that order, and new ones are appended. */
const stores = new Map<string, MeetingStore>();
/** The id is kept because the database of a meeting may become unreadable. */
interface OpenStream {
  store: MeetingStore;
  stream_id: string;
  meeting_id: string;
}
let active: OpenStream | null = null;
/** The meeting open on screen. */
let viewed: string | null = null;
/**
 * One request runs at a time and may take many seconds, so a long backlog must not
 * keep the user waiting: live capture first, then the open meeting, then the oldest.
 */
const servingOrder = () =>
  new Set(
    [active?.store, stores.get(viewed ?? ""), ...stores.values()].filter(
      (s) => s !== undefined,
    ),
  );
const captions = new Map<string, { store: MeetingStore; live: LiveCaptions }>();
// The partial line currently shows a preview result rather than live text.
let previewShown = false;
// A Realtime-only server refused previews for this recording.
let previewRejected: string | null = null;

function stopCaptions(sid: string) {
  const session = captions.get(sid);
  if (!session) return;
  session.live.stop();
  if (session.live.idle) captions.delete(sid);
}

function cancelCaptions(store?: MeetingStore) {
  for (const [sid, session] of captions) {
    if (store && store !== session.store) continue;
    session.live.cancel();
    captions.delete(sid);
    event({ type: "partial", meeting_id: session.store.meeting.id, text: "" });
  }
}
// An attached audio file being written; mutually exclusive with live capture.
let importing: OpenStream | null = null;
let sttBusy = false,
  summaryBusy = false,
  previewAt = 0;
const summaryAt = new Map<string, number>();
let stopping = false;
const controllers = new Map<
  AbortController,
  { store: MeetingStore; done: Promise<void> }
>();
const detaching = new Set<MeetingStore>();
const exporting = new Set<MeetingStore>();
const detachedDirectories = new Set<string>();
let modelMutationBusy = false;
let diagnosticController: AbortController | undefined;
let lastDiagnostic: LocalDiagnostic | null = null;
function trackInference(store: MeetingStore, controller: AbortController) {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  controllers.set(controller, { store, done });
  return () => {
    controllers.delete(controller);
    resolveDone();
  };
}
let previewController: AbortController | undefined;
const inferenceTemporary = join(config.dataDirectory, "inference-tmp");
// Stale CLI inputs are local copies, never the authoritative recording.
rmSync(inferenceTemporary, { recursive: true, force: true });
mkdirSync(inferenceTemporary, { recursive: true });
const transient = (error: unknown) =>
  /CONNECTION|DISCONNECTED|SEND_FAILED|TIMEOUT|ALREADY_RUNNING|BUSY|UNAVAILABLE|NOT_READY/.test(
    error instanceof Error ? error.message : "",
  );
const event = (value: AppEvent) => parentPort!.postMessage({ event: value });
const changed = (meeting_id?: string) => event({ type: "changed", meeting_id });
const models = new ModelManager({
  modelDirectory: join(config.dataDirectory, "models"),
  nativeDirectory: config.nativeDirectory,
  selectedModelId: config.localModelId,
});
const compute = new LocalComputeManager({
  nativeDirectory: config.nativeDirectory,
  preference: config.localCompute,
  cpuReady: () => models.status().engine_ready,
});
void compute.refresh().then(() => {
  if (!stopping) changed();
});
/**
 * The same for minutes, except that requested ones precede automatic updates:
 * during a recording those never end, while a request is a limited amount of work.
 */
function summaryOrder(): MeetingStore[] {
  const requested: MeetingStore[] = [];
  const automatic: MeetingStore[] = [];
  for (const s of servingOrder()) {
    let work: MeetingStore["work"] | undefined;
    try {
      work = s.work;
    } catch {}
    (work?.final_requested || work?.manual_requested
      ? requested
      : automatic
    ).push(s);
  }
  return [...requested, ...automatic];
}
const found: { store: MeetingStore; meeting: Meeting }[] = [];
for (const root of new Set([...config.storageRoots, config.storageDirectory])) {
  let directories;
  try {
    mkdirSync(root, { recursive: true });
    directories = readdirSync(root, { withFileTypes: true });
  } catch {
    event({
      type: "status",
      message:
        "저장 폴더에 접근할 수 없습니다. 디스크 연결과 설정의 저장 위치를 확인하세요.",
    });
    continue;
  }
  for (const name of directories) {
    if (!name.isDirectory() || name.name.startsWith(".")) continue;
    const path = join(root, name.name);
    if (!existsSync(join(path, "meeting.sqlite"))) continue;
    try {
      const s = new MeetingStore(path);
      s.recover();
      found.push({ store: s, meeting: s.meeting });
    } catch {
      event({
        type: "status",
        message:
          "일부 회의 파일을 열지 못했습니다. 원본 파일은 보존되어 있습니다.",
      });
    }
  }
}
// Folder names are random, so their order says nothing about age.
found.sort((a, b) => a.meeting.created_at.localeCompare(b.meeting.created_at));
for (const { store, meeting } of found) stores.set(meeting.id, store);
const get = (mid: string) => {
  const s = stores.get(mid);
  if (!s) throw new Error("회의를 찾을 수 없습니다.");
  if (detaching.has(s)) throw new Error("회의를 삭제하는 중입니다.");
  return s;
};
const settings = (): ClientSettings => ({
  server_url: config.serverUrl,
  has_api_key: !!config.apiKey,
  storage_directory: config.storageDirectory,
  last_stt_mode: config.lastSttMode,
  summary_interval_seconds: config.summaryIntervalSeconds!,
  summary_provider: config.summaryProvider!,
  vllm_url: config.vllmUrl!,
  has_vllm_api_key: !!config.vllmApiKey,
  vllm_model: config.vllmModel!,
  whisper_url: config.whisperUrl!,
  whisper_model: config.whisperModel!,
  has_whisper_api_key: !!config.whisperApiKey,
  whisper_preview: config.whisperPreview!,
  model_status: models.status(),
  local_compute: compute.selected,
  local_compute_status: compute.status(!!diagnosticController, lastDiagnostic),
  hardware: {
    logical_cores: cpus().length,
    memory_gib: Math.round(totalmem() / 1024 ** 3),
    recommended_model_id:
      Math.round(totalmem() / 1024 ** 3) >= 16 && cpus().length >= 8
        ? "whisper-small-q5_1"
        : Math.round(totalmem() / 1024 ** 3) >= 8 && cpus().length >= 4
          ? "whisper-base-q5_1"
          : "whisper-tiny-q5_1",
  },
});
const summaryConfigured = () =>
  config.summaryProvider === "vllm"
    ? !!config.vllmUrl && !!config.vllmModel
    : !!config.serverUrl && !!config.apiKey;
const progress = new ProcessingTracker();
/** Display only: a meeting that cannot be read simply shows no progress. */
function processing(): AppState["processing"] {
  const result: AppState["processing"] = {};
  for (const [mid, s] of stores) {
    if (s === active?.store || s === importing?.store) continue;
    try {
      const work = progress.of(s, summaryConfigured());
      if (work) result[mid] = work;
    } catch {}
  }
  return result;
}
/** Minutes left unfinished earlier are shown again once they can go on. */
function resumeMinutes(s: MeetingStore) {
  try {
    progress.minutesResumed(s);
  } catch {}
}
for (const s of stores.values()) resumeMinutes(s);
/** A changed model gives failed work of every meeting another chance. */
function retryAll() {
  for (const s of stores.values())
    if (!detaching.has(s)) {
      s.retry();
      resumeMinutes(s);
    }
}
const readable = new WeakMap<MeetingStore, Meeting>();
/** One unreadable meeting must not keep the window from showing all the others. */
function overview(s: MeetingStore): Meeting[] {
  try {
    const meeting = s.meeting;
    readable.set(s, meeting);
    return [meeting];
  } catch {
    const last = readable.get(s);
    return last
      ? [{ ...last, error: "회의 파일을 읽지 못했습니다. 디스크 연결을 확인하세요." }]
      : [];
  }
}
const state = (): AppState => ({
  meetings: [...stores.values()]
    .flatMap(overview)
    .sort((a, b) => b.created_at.localeCompare(a.created_at)),
  processing: processing(),
  settings: settings(),
  active_stream_id: active?.stream_id ?? null,
  active_meeting_id: active?.meeting_id ?? null,
  importing_meeting_id: importing?.meeting_id ?? null,
  version: config.appVersion ?? "dev",
});
const notified = new WeakMap<MeetingStore, number>();
/** Meetings whose last claim failed; their queue cannot be served, so previews go on. */
const unclaimable = new WeakSet<MeetingStore>();
/** One broken meeting must not stop the others, nor repeat its notice on every tick. */
function skipMeeting(s: MeetingStore, error: unknown) {
  if (error instanceof UnreadableAudioError) {
    // Already recorded on the meeting, which shows the affected time range.
    changed(s.meeting.id);
    return;
  }
  const now = Date.now();
  if (now - (notified.get(s) ?? -Infinity) < 60_000) return;
  notified.set(s, now);
  let name = "일부 회의";
  try {
    name = `'${s.meeting.title}' 회의`;
  } catch {}
  event({
    type: "status",
    message: `${name}를 처리하지 못했습니다. ${readableError(error)}`,
  });
}
const readableError = (e: unknown) => {
  const code = e instanceof Error ? e.message : "알 수 없는 오류";
  const map: Record<string, string> = {
    SERVER_API_KEY_REQUIRED: "서버 주소와 API 키를 설정하세요.",
    MODEL_NOT_INSTALLED: "로컬 음성 모델을 먼저 설치하세요.",
    LOCAL_ENGINE_NOT_INSTALLED: "로컬 인식 실행파일이 설치되지 않았습니다.",
    LOCAL_VAD_NOT_INSTALLED:
      "음성 감지 모듈이 없습니다. 최신 Meetive를 다시 설치하세요.",
    LOCAL_VAD_MODEL_NOT_INSTALLED:
      "음성 감지 모델이 없습니다. 최신 Meetive를 다시 설치하세요.",
    INVALID_LOCAL_VAD_RESULT:
      "음성 감지 결과를 확인하지 못했습니다. 녹음은 보관되며 다시 시도합니다.",
    INVALID_LOCAL_VAD_INPUT:
      "음성 감지 입력을 확인하지 못했습니다. 녹음은 보관됩니다.",
    LOCAL_VAD_START_FAILED:
      "음성 감지 모듈을 실행하지 못했습니다. 녹음은 보관됩니다.",
    LOCAL_VAD_OUTPUT_TOO_LARGE:
      "음성 감지 결과가 처리 한도를 넘었습니다. 녹음은 보관됩니다.",
    LOCAL_VAD_TIMEOUT: "음성 감지 시간이 초과되었습니다. 녹음은 보관됩니다.",
    LOCAL_VAD_FAILED: "음성 감지를 완료하지 못했습니다. 녹음은 보관됩니다.",
    INVALID_LOCAL_COMPUTE: "처리 장치를 확인하세요.",
    LOCAL_DEVICE_UNAVAILABLE:
      "선택한 GPU를 찾을 수 없습니다. 장치 목록을 새로고침하세요.",
    GPU_PROBE_BUSY: "GPU 확인이 끝난 후 다시 시도하세요.",
    LOCAL_DIAGNOSTIC_NOT_INSTALLED:
      "속도 진단 음원이 없습니다. 최신 앱을 다시 설치하세요.",
    LOCAL_DIAGNOSTIC_INVALID:
      "속도 진단 음원을 확인하지 못했습니다. 최신 앱을 다시 설치하세요.",
    REMOTE_STT_CONNECTION_FAILED:
      "인식 서버에 연결할 수 없습니다. 녹음은 PC에 보관됩니다.",
    REMOTE_STT_DISCONNECTED: "인식 서버 연결이 끊겼습니다. 원본은 보관됩니다.",
    REMOTE_SUMMARY_CONNECTION_FAILED: "요약 서버에 연결할 수 없습니다.",
    SUMMARY_CONNECTION_FAILED:
      "요약 서버 연결을 기다립니다. 녹취록은 PC에 보관됩니다.",
    SUMMARY_CANCELLED_OR_TIMEOUT: "요약 응답이 지연되어 다시 시도합니다.",
    SUMMARY_BUSY: "요약 서버가 혼잡하여 잠시 후 다시 시도합니다.",
    SUMMARY_UNAVAILABLE: "요약 서버가 준비되지 않아 잠시 후 다시 시도합니다.",
    INVALID_MODEL_OUTPUT:
      "요약의 형식이나 근거를 확인하지 못했습니다. 다시 시도하세요.",
    INPUT_TOO_LARGE: "요약 입력이 커서 더 작은 범위로 나눕니다.",
  };
  if (isWhisperErrorCode(code)) return whisperConnectionError(e);
  return (
    map[code] ??
    (/^(?:VLLM_|INVALID_VLLM_|INVALID_SUMMARY_|SUMMARY_|MISSING_ORIGINAL_EVIDENCE)/.test(
      code,
    )
      ? summaryConnectionError(e)
      : code)
  );
};

async function serverTranscription(
  task: NonNullable<ReturnType<MeetingStore["claimUnit"]>>,
  signal: AbortSignal,
) {
  const { request, pcm } = task;
  const live = captions.get(request.stream_id)?.live;
  const backup = request.purpose === "final" ? await live?.take(request) : null;
  if (live?.idle) captions.delete(request.stream_id);
  signal.throwIfAborted();
  if (backup && !backup.audio) return backup.result;
  try {
    return await new RemoteTranscriber({
      serverUrl: config.serverUrl, apiKey: config.apiKey,
    }).transcribe(request, pcm, signal, !!backup);
  } catch (error) {
    if (signal.aborted || !backup) throw error;
    return backup.result;
  }
}

async function transcribe(
  s: MeetingStore,
  task: NonNullable<ReturnType<MeetingStore["claimUnit"]>>,
  preview = false,
) {
  const controller = new AbortController();
  const completed = trackInference(s, controller);
  const samples =
    task.request.owned_end_sample - task.request.owned_start_sample;
  if (preview) previewController = controller;
  else progress.claimed(s);
  try {
    if (s.meeting.stt_mode === "local" && !models.status().ready)
      throw new Error("MODEL_NOT_INSTALLED");
    const result =
      s.meeting.stt_mode === "local"
        ? (
            await runLocalRecognition({
              compute,
              nativeDirectory: config.nativeDirectory,
              modelPath: models.modelPath,
              model: models.manifest,
              temporaryDirectory: inferenceTemporary,
              request: task.request,
              pcm: task.pcm,
              signal: controller.signal,
              onFallback: () => changed(s.meeting.id),
            })
          ).result
        : s.meeting.stt_mode === "openai"
          ? await new WhisperApiTranscriber({
              serverUrl: config.whisperUrl!,
              apiKey: config.whisperApiKey!,
              model: config.whisperModel!,
            }).transcribe(task.request, task.pcm, controller.signal)
          : await serverTranscription(task, controller.signal);
    if (stopping || detaching.has(s) || controller.signal.aborted) return;
    if (preview) {
      if (active?.stream_id === task.request.stream_id &&
          !captions.get(active.stream_id)?.live.showingLive) {
        previewShown = true;
        event({
          type: "partial",
          meeting_id: s.meeting.id,
          text: result.segments.map((x) => x.text).join(" "),
        });
      }
    } else {
      s.acceptStt(task.request, result);
      progress.finished(s, samples, true);
      // Clear a preview of the just-stored speech, but never live text.
      if (active?.stream_id === task.request.stream_id &&
          (previewShown || !captions.get(active.stream_id)?.live.showingLive)) {
        previewShown = false;
        event({ type: "partial", meeting_id: s.meeting.id, text: "" });
      }
      changed(s.meeting.id);
    }
  } catch (e) {
    if (!preview && controller.signal.aborted) return;
    if (preview && e instanceof Error && e.message.includes("PREVIEW_UNAVAILABLE"))
      previewRejected = task.request.stream_id;
    if (!preview && !stopping && !detaching.has(s)) {
      progress.finished(s, samples, false);
      s.failUnit(task.request, sttErrorText(e) ?? readableError(e));
      if (s.meeting.stt_mode !== "local" && transient(e))
        s.db
          .prepare(
            "UPDATE units SET state='retry',attempts=0,available_at=? WHERE id=? AND generation=? AND state!='done'",
          )
          .run(
            Date.now() + 10000,
            task.request.job_id,
            task.request.attempt_generation,
          );
      changed(s.meeting.id);
    }
  } finally {
    completed();
    if (previewController === controller) previewController = undefined;
  }
}
const sttConfigured = (s: MeetingStore) =>
  s.meeting.stt_mode === "local"
    ? models.status().ready
    : s.meeting.stt_mode === "openai"
      ? !!config.whisperUrl
      : !!config.serverUrl && !!config.apiKey;
/** Whether the next tick would transcribe stored speech of this meeting. */
function speechWaiting(s: MeetingStore): boolean {
  try {
    return (
      !detaching.has(s) &&
      !unclaimable.has(s) &&
      sttConfigured(s) &&
      s.hasClaimableUnit
    );
  } catch {
    return false;
  }
}
async function tickStt() {
  if (stopping) return;
  if (modelMutationBusy) {
    if (progress.idle()) changed();
    return;
  }
  if (sttBusy) {
    if (
      previewController &&
      [...stores.values()].some(speechWaiting)
    )
      previewController.abort();
    return;
  }
  sttBusy = true;
  try {
    for (const s of servingOrder()) {
      if (detaching.has(s)) continue;
      let task: ReturnType<MeetingStore["claimUnit"]>;
      try {
        if (!sttConfigured(s)) continue;
        task = s.claimUnit();
        unclaimable.delete(s);
      } catch (e) {
        unclaimable.add(s);
        skipMeeting(s, e);
        continue;
      }
      if (task) {
        changed(s.meeting.id);
        await transcribe(s, task);
        return;
      }
    }
    if (progress.idle()) changed();
    if (!active) return;
    const { store, stream_id } = active;
    const live = captions.get(stream_id)?.live;
    let p: ReturnType<MeetingStore["preview"]> = null;
    try {
      if (
        !live?.showingLive &&
        live?.previewAllowed !== false &&
        previewRejected !== stream_id &&
        Date.now() - previewAt >= 2000 &&
        // Each preview re-sends the open tail; for a third-party API this is opt-in.
        (store.meeting.stt_mode !== "openai" || config.whisperPreview)
      )
        p = store.preview(stream_id);
    } catch (e) {
      skipMeeting(store, e);
    }
    if (p) {
      previewAt = Date.now();
      await transcribe(store, p, true);
    }
  } catch (e) {
    event({ type: "status", message: readableError(e) });
  } finally {
    sttBusy = false;
  }
}
async function tickSummary() {
  if (summaryBusy || stopping) return;
  summaryBusy = true;
  try {
    for (const s of summaryOrder()) {
      if (detaching.has(s)) continue;
      let task: ReturnType<MeetingStore["prepareSummary"]>;
      try {
        const w = s.work;
        if (
          !summaryConfigured() &&
          s.db.prepare("SELECT 1 FROM segments LIMIT 1").get()
        )
          continue;
        const lastStarted = summaryAt.get(s.meeting.id);
        if (
          !w.final_requested &&
          !w.manual_requested &&
          lastStarted !== undefined &&
          Date.now() - lastStarted < config.summaryIntervalSeconds! * 1000
        )
          continue;
        task = s.prepareSummary();
      } catch (e) {
        skipMeeting(s, e);
        continue;
      }
      if (!task) continue;
      summaryAt.set(s.meeting.id, Date.now());
      changed(s.meeting.id);
      const ctrl = new AbortController();
      const completed = trackInference(s, ctrl);
      const settingsGeneration = summarySettingsGeneration;
      try {
        // The adapter owns a copy of this request's settings across all network awaits.
        const provider = !task.request.segments.length
          ? undefined
          : config.summaryProvider === "vllm"
            ? new VllmSummaryClient({
                serverUrl: config.vllmUrl!,
                apiKey: config.vllmApiKey!,
                model: config.vllmModel!,
              })
            : new SummaryClient({
                serverUrl: config.serverUrl,
                apiKey: config.apiKey,
              });
        const result = provider
          ? await provider.summarize(task.request, ctrl.signal)
          : {
              changes: [],
              model_info: { engine: "none", model: "none", revision: "none" },
            };
        if (!stopping && !detaching.has(s)) s.acceptSummary(task, result);
      } catch (e) {
        if (!stopping && !detaching.has(s) && !ctrl.signal.aborted) {
          s.failSummary(
            task,
            readableError(e),
            summaryStoppedText(e, e instanceof SummaryInferenceError),
          );
          if (transient(e)) {
            const suppliedDelay =
              e instanceof Error && "retryAfterMs" in e
                ? e.retryAfterMs
                : undefined;
            const retryDelay =
              typeof suppliedDelay === "number" &&
              Number.isFinite(suppliedDelay)
                ? Math.max(1000, Math.min(300000, suppliedDelay))
                : 10000;
            s.db
              .prepare(
                "UPDATE work SET state='idle',attempts=0,available_at=? WHERE id=1 AND generation=?",
              )
              .run(Date.now() + retryDelay, task.generation);
            summaryAt.delete(s.meeting.id);
          }
          if (e instanceof Error && e.message.startsWith("VLLM_"))
            s.db
              .prepare(
                "UPDATE work SET state='failed' WHERE id=1 AND generation=? AND state!='running'",
              )
              .run(task.generation);
          // A setting corrected during an old request also applies if that request fails.
          if (
            settingsGeneration !== summarySettingsGeneration &&
            s.retrySummary()
          ) {
            resumeMinutes(s);
            summaryAt.delete(s.meeting.id);
          }
        }
      } finally {
        if (!stopping && !detaching.has(s)) changed(s.meeting.id);
        completed();
      }
      return;
    }
  } catch (e) {
    event({ type: "status", message: readableError(e) });
  } finally {
    summaryBusy = false;
  }
}
const sttTimer = setInterval(() => void tickStt(), 250);
const summaryTimer = setInterval(() => void tickSummary(), 1000);

const methods: Record<string, (...args: any[]) => any> = {
  getState: state,
  getMeeting: (mid: string) => get(mid).detail(),
  viewMeeting: (mid: unknown) => {
    viewed = typeof mid === "string" ? mid : null;
  },
  createMeeting: (input: CreateMeetingInput) => {
    if (
      typeof input.title !== "string" ||
      typeof input.auto_summary !== "boolean" ||
      !input.title.trim() ||
      input.title.length > 200 ||
      !STT_MODES.includes(input.stt_mode) ||
      !Array.isArray(input.glossary) ||
      input.glossary.length > 100 ||
      input.glossary.some((x) => typeof x !== "string" || x.length > 100)
    )
      throw new Error("회의 정보를 확인하세요.");
    const path = join(config.storageDirectory, randomUUID());
    const s = new MeetingStore(path, input);
    stores.set(s.meeting.id, s);
    config.lastSttMode = input.stt_mode;
    changed();
    return s.detail();
  },
  startCapture: (mid: string) => {
    if (diagnosticController)
      throw new Error("속도 진단이 끝난 후 녹음을 시작하세요.");
    if (active)
      throw new Error("이 PC에서는 한 번에 하나의 회의만 녹음할 수 있습니다.");
    if (importing)
      throw new Error(
        "오디오 파일을 첨부하는 중에는 녹음할 수 없습니다. 첨부가 끝난 뒤 다시 시도하세요.",
      );
    const s = get(mid);
    const stream_id = s.start();
    active = { store: s, stream_id, meeting_id: mid };
    progress.reset(s);
    if (s.meeting.stt_mode === "server" && config.serverUrl && config.apiKey) {
      const live = new LiveCaptions(
        { serverUrl: config.serverUrl, apiKey: config.apiKey },
        (text) => {
          if (active?.stream_id !== stream_id) return;
          previewShown = false;
          event({ type: "partial", meeting_id: mid, text });
        },
      );
      captions.set(stream_id, { store: s, live });
    }
    changed(mid);
    return { stream_id };
  },
  appendPcm: (sid: string, bytes: Uint8Array) => {
    if (!active || active.stream_id !== sid)
      throw new Error("활성 녹음이 아닙니다.");
    const boundaries: number[] = [];
    const saved = active.store.append(sid, bytes, boundaries);
    captions.get(sid)?.live.append(bytes, boundaries);
    return saved;
  },
  stopCapture: (sid: string, reason?: string) => {
    if (!active || active.stream_id !== sid) return;
    const s = active.store;
    s.stop(sid, reason);
    stopCaptions(sid);
    event({ type: "partial", meeting_id: s.meeting.id, text: "" });
    previewController?.abort();
    active = null;
    progress.reset(s);
    changed(s.meeting.id);
  },
  pauseCapture: (sid: string) => {
    if (!active || active.stream_id !== sid) return;
    const s = active.store;
    s.pause(sid);
    stopCaptions(sid);
    previewController?.abort();
    active = null;
    progress.reset(s);
    event({ type: "partial", meeting_id: s.meeting.id, text: "" });
    changed(s.meeting.id);
  },
  finishCapture: (mid: string) => {
    const s = get(mid);
    if (active?.store === s) throw new Error("녹음을 중지한 뒤 종료하세요.");
    if (importing?.store === s)
      throw new Error("오디오 파일 첨부가 끝난 뒤 종료하세요.");
    s.finish();
    changed(mid);
  },
  startImport: (mid: string) => {
    if (diagnosticController)
      throw new Error("속도 진단이 끝난 후 오디오 파일을 첨부하세요.");
    if (active)
      throw new Error(
        "녹음 중에는 오디오 파일을 첨부할 수 없습니다. 녹음을 일시중지하거나 종료한 뒤 다시 시도하세요.",
      );
    if (importing)
      throw new Error(
        "다른 오디오 파일을 첨부하는 중입니다. 완료된 뒤 다시 시도하세요.",
      );
    const s = get(mid);
    if (exporting.has(s))
      throw new Error("내보내기가 끝난 뒤 오디오 파일을 첨부하세요.");
    const stream_id = s.startImport();
    importing = { store: s, stream_id, meeting_id: mid };
    changed(mid);
    return { stream_id };
  },
  importPcm: (sid: string, bytes: Uint8Array) => {
    const job = importing;
    if (!job || job.stream_id !== sid)
      throw new Error("진행 중인 오디오 첨부가 아닙니다.");
    try {
      return job.store.appendImport(sid, bytes);
    } catch (error) {
      // A failed block leaves no half-written import behind.
      job.store.abortImport(sid);
      importing = null;
      changed(job.meeting_id);
      throw error;
    }
  },
  finishImport: (sid: string) => {
    const job = importing;
    if (!job || job.stream_id !== sid)
      throw new Error("진행 중인 오디오 첨부가 아닙니다.");
    try {
      job.store.finishImport(sid);
    } catch (error) {
      job.store.abortImport(sid);
      throw error;
    } finally {
      importing = null;
      changed(job.meeting_id);
    }
  },
  cancelImport: (sid: string) => {
    const job = importing;
    if (!job || job.stream_id !== sid) return;
    job.store.abortImport(sid);
    importing = null;
    changed(job.meeting_id);
  },
  editSegment: (mid: string, sid: string, revision: number, text: string) => {
    get(mid).editSegment(sid, revision, text);
    changed(mid);
  },
  editItem: (mid: string, iid: string, revision: number, patch: any) => {
    get(mid).editItem(iid, revision, patch);
    changed(mid);
  },
  requestSummary: (mid: string, final: boolean, partial = false) => {
    get(mid).requestSummary(final, partial);
    progress.minutesRequested(get(mid));
    summaryAt.delete(mid);
    changed(mid);
  },
  approveMeeting: (mid: string, revision: number, partial = false) => {
    get(mid).approve(revision, partial);
    changed(mid);
  },
  /** Stops recognition and minutes of stored audio; retryMeeting continues them. */
  cancelProcessing: (mid: string) => {
    const s = get(mid);
    if (active?.store === s)
      throw new Error("녹음 중에는 처리를 취소할 수 없습니다.");
    if (importing?.store === s)
      throw new Error("오디오 파일 첨부를 먼저 취소하세요.");
    if (!s.cancelProcessing()) return false;
    cancelCaptions(s);
    for (const [controller, task] of controllers)
      if (task.store === s) controller.abort();
    progress.cancelled(s);
    changed(mid);
    return true;
  },
  retryMeeting: (mid: string) => {
    const s = get(mid);
    // A recording is retried for its own speech; an older backlog would go before it.
    if (active?.store !== s) s.resumeProcessing();
    s.retry();
    progress.minutesRequested(get(mid));
    summaryAt.delete(mid);
    changed(mid);
  },
  getAudioClip: (mid: string, sid: string) => get(mid).audioClip(sid),
  updateSettings: (patch: any) => {
    if (
      "summaryIntervalSeconds" in patch &&
      !isSummaryIntervalSeconds(patch.summaryIntervalSeconds)
    )
      throw new Error("자동 요약 주기는 10~600초 사이의 정수로 입력하세요.");
    const serverChanged =
      ("serverUrl" in patch && patch.serverUrl !== config.serverUrl) ||
      ("apiKey" in patch && patch.apiKey !== config.apiKey);
    const whisperChanged = ["whisperUrl", "whisperApiKey", "whisperModel"].some(
      (key) =>
        key in patch && patch[key] !== config[key as keyof typeof config],
    );
    const summaryChanged =
      ["summaryProvider", "vllmUrl", "vllmApiKey", "vllmModel"].some(
        (key) =>
          key in patch && patch[key] !== config[key as keyof typeof config],
      ) ||
      (serverChanged &&
        (patch.summaryProvider ?? config.summaryProvider) === "meetive");
    Object.assign(config, patch);
    if (serverChanged) {
      cancelCaptions();
      previewRejected = null;
      if (active?.store.meeting.stt_mode === "server") previewController?.abort();
      for (const s of stores.values())
        if (!detaching.has(s) && s.meeting.stt_mode === "server")
          s.retryTranscription();
    }
    if (patch.whisperPreview === false && active?.store.meeting.stt_mode === "openai") {
      previewController?.abort();
      event({ type: "partial", meeting_id: active.store.meeting.id, text: "" });
    }
    if (whisperChanged)
      for (const s of stores.values())
        if (!detaching.has(s) && s.meeting.stt_mode === "openai")
          s.retryTranscription();
    if (summaryChanged) {
      summarySettingsGeneration++;
      for (const s of stores.values())
        if (!detaching.has(s) && s.retrySummary()) {
          resumeMinutes(s);
          summaryAt.delete(s.meeting.id);
        }
    }
    changed();
    return settings();
  },
  downloadModel: async (modelId?: string) => {
    if (active || sttBusy || modelMutationBusy)
      throw new Error("녹음과 인식이 끝난 후 모델을 설치하세요.");
    modelMutationBusy = true;
    try {
      await models.download(() => changed(), undefined, modelId);
      retryAll();
    } finally {
      modelMutationBusy = false;
      changed();
    }
  },
  importModel: async (path: string, modelId?: string) => {
    if (active || sttBusy || modelMutationBusy)
      throw new Error("녹음과 인식이 끝난 후 모델을 설치하세요.");
    modelMutationBusy = true;
    try {
      await models.import(path, () => changed(), modelId);
      retryAll();
    } finally {
      modelMutationBusy = false;
      changed();
    }
  },
  selectModel: (modelId: string) => {
    if (active || sttBusy || modelMutationBusy)
      throw new Error("녹음과 인식이 끝난 후 모델을 선택하세요.");
    models.select(modelId);
    config.localModelId = models.manifest.id;
    compute.resetFailure();
    retryAll();
    changed();
    return settings();
  },
  setLocalCompute: (preference: string) => {
    if (active || sttBusy || modelMutationBusy)
      throw new Error("녹음과 인식이 끝난 후 처리 장치를 선택하세요.");
    compute.setPreference(preference);
    config.localCompute = compute.selected;
    for (const s of stores.values())
      if (!detaching.has(s) && s.meeting.stt_mode === "local")
        s.retryTranscription();
    changed();
    return settings();
  },
  refreshLocalDevices: async () => {
    if (active || sttBusy || modelMutationBusy)
      throw new Error("녹음과 인식이 끝난 후 장치를 확인하세요.");
    modelMutationBusy = true;
    try {
      const refresh = compute.refresh();
      changed();
      await refresh;
      for (const s of stores.values())
        if (!detaching.has(s) && s.meeting.stt_mode === "local")
          s.retryTranscription();
      return settings();
    } finally {
      modelMutationBusy = false;
      changed();
    }
  },
  diagnoseLocalModel: async () => {
    if (active || sttBusy || modelMutationBusy || compute.status().probing)
      throw new Error("녹음·인식·모델 설치와 장치 확인이 끝난 후 진단하세요.");
    if (!models.status().ready) throw new Error("MODEL_NOT_INSTALLED");
    modelMutationBusy = true;
    const controller = new AbortController();
    diagnosticController = controller;
    compute.resetFailure();
    lastDiagnostic = null;
    changed();
    const model = models.manifest;
    let execution = compute.execution();
    let seconds = 0;
    const start = performance.now();
    try {
      const pcm = await loadDiagnosticPcm(config.nativeDirectory);
      seconds = pcm.length / 32000;
      const sampleCount = pcm.length / 2;
      const output = await runLocalRecognition({
        compute,
        nativeDirectory: config.nativeDirectory,
        modelPath: models.modelPath,
        model,
        temporaryDirectory: inferenceTemporary,
        request: {
          type: "start",
          job_id: `diagnostic-${randomUUID()}`,
          attempt_generation: 1,
          stream_id: "synthetic-diagnostic",
          purpose: "final",
          sample_rate: 16000,
          input_start_sample: 0,
          owned_start_sample: 0,
          owned_end_sample: sampleCount,
          sample_count: sampleCount,
          language: "ko",
          glossary: [],
        },
        pcm,
        signal: controller.signal,
        onFallback: () => changed(),
      });
      execution = output.execution;
      const transcript = output.result.segments
        .map((segment) => segment.text)
        .join(" ");
      const elapsed = (performance.now() - start) / 1000;
      lastDiagnostic = {
        model_id: model.id,
        backend: execution.backend,
        device_name: execution.deviceName,
        audio_seconds: seconds,
        elapsed_seconds: elapsed,
        real_time_factor: elapsed / seconds,
        transcript,
        passed: !!transcript.trim(),
        timestamp: new Date().toISOString(),
        message: transcript.trim()
          ? "예시 음원의 실제 인식을 완료했습니다. 모델 로딩을 포함한 1회 측정이며 회의 정확도나 장시간 처리 속도를 보장하지 않습니다."
          : "예시 음원에서 발언을 인식하지 못했습니다. 모델과 장치 상태를 확인하세요.",
      };
      return lastDiagnostic;
    } catch (error) {
      const elapsed = (performance.now() - start) / 1000;
      execution = compute.execution();
      lastDiagnostic = {
        model_id: model.id,
        backend: execution.backend,
        device_name: execution.deviceName,
        audio_seconds: seconds,
        elapsed_seconds: elapsed,
        real_time_factor: seconds ? elapsed / seconds : 0,
        transcript: "",
        passed: false,
        message: readableError(error),
        timestamp: new Date().toISOString(),
      };
      return lastDiagnostic;
    } finally {
      diagnosticController = undefined;
      modelMutationBusy = false;
      if (!stopping) changed();
    }
  },
  exportMeeting: async (mid: string, kind: string, destination: string) => {
    const s = get(mid);
    if (importing?.store === s)
      throw new Error("오디오 파일 첨부가 끝난 뒤 내보내세요.");
    if (kind === "bundle") {
      if (exporting.has(s))
        throw new Error("이 회의의 내보내기가 진행 중입니다.");
      exporting.add(s);
      try {
        await exportBundle(s, destination);
        return destination;
      } finally {
        exporting.delete(s);
      }
    }
    if (kind === "minutes" || kind === "transcript") {
      writeFileSync(destination, s.markdown(kind), "utf8");
      return destination;
    }
    if (kind === "audio") {
      if (s.meeting.capture_state === "recording")
        throw new Error("녹음 종료 후 내보내세요.");
      mkdirSync(destination, { recursive: true });
      const streams = s.db
        .prepare(
          "SELECT id,total_samples,start_ms FROM streams ORDER BY start_ms",
        )
        .all() as any[];
      for (const stream of streams) {
        const fd = openSync(join(destination, `${stream.id}.wav`), "wx");
        try {
          writeAll(fd, wavHeader(stream.total_samples), 0);
          for (
            let start = 0;
            start < stream.total_samples;
            start += 16000 * 60
          ) {
            const pcm = s.readRange(
              stream.id,
              start,
              Math.min(stream.total_samples, start + 16000 * 60),
            );
            writeAll(fd, pcm, 44 + start * 2);
          }
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      writeFileSync(
        join(destination, "timeline.json"),
        JSON.stringify(streams, null, 2),
      );
      return destination;
    }
    throw new Error("지원하지 않는 내보내기 형식입니다.");
  },
  /** Clipboard payload: the exact Markdown export as text plus an HTML rendering. */
  copyContent: (mid: string, kind: string) => {
    if (kind !== "minutes" && kind !== "transcript")
      throw new Error("지원하지 않는 복사 형식입니다.");
    const s = get(mid);
    const detail = s.detail();
    return {
      text: s.markdown(kind),
      html:
        kind === "minutes"
          ? renderMinutesHtml(detail)
          : renderTranscriptHtml(detail),
    };
  },
  /** Standalone print/PDF document for the minutes. */
  minutesDocument: (
    mid: string,
    includeTranscript: boolean,
    includeFlow = false,
  ) => {
    const detail = get(mid).detail();
    return {
      title: detail.meeting.title,
      html: renderPrintDocument(
        renderMinutesHtml(detail, {
          includeTranscript: includeTranscript === true,
          includeFlow: includeFlow === true,
          generatedAt: new Date().toISOString(),
        }),
        `${detail.meeting.title} 회의록`,
      ),
    };
  },
  getMinutesHistory: (mid: string) => get(mid).minutesHistory(),
  getMinutesVersion: (mid: string, versionId: string) =>
    get(mid).minutesVersion(versionId),
  importMeeting: async (source: string) => {
    const path = await importBundle(
      source,
      config.storageDirectory,
      new Set(stores.keys()),
    );
    const s = new MeetingStore(path);
    s.recover();
    stores.set(s.meeting.id, s);
    changed();
    return s.meeting.id;
  },
  getMeetingDirectory: (mid: string) => get(mid).directory,
  detachMeeting: async (mid: string) => {
    const s = get(mid);
    if (active?.store === s) throw new Error("녹음을 중지한 뒤 삭제하세요.");
    if (importing?.store === s)
      throw new Error("오디오 파일 첨부를 취소한 뒤 삭제하세요.");
    if (exporting.has(s)) throw new Error("내보내기가 끝난 뒤 삭제하세요.");
    detaching.add(s);
    cancelCaptions(s);
    try {
      const pending = [...controllers].filter(([, task]) => task.store === s);
      for (const [controller] of pending) controller.abort();
      await Promise.all(pending.map(([, task]) => task.done));
      const directory = s.directory;
      s.close();
      stores.delete(mid);
      summaryAt.delete(mid);
      detachedDirectories.add(directory);
      changed();
      return directory;
    } finally {
      detaching.delete(s);
    }
  },
  reattachMeeting: (directory: string) => {
    if (!detachedDirectories.has(directory))
      throw new Error("복원할 회의 경로가 올바르지 않습니다.");
    const s = new MeetingStore(directory);
    s.recover();
    if (stores.has(s.meeting.id)) {
      s.close();
      throw new Error("이미 보관 중인 회의입니다.");
    }
    stores.set(s.meeting.id, s);
    detachedDirectories.delete(directory);
    changed();
    return s.meeting.id;
  },
  shutdown: () => {
    stopping = true;
    cancelCaptions();
    compute.close();
    diagnosticController?.abort();
    clearInterval(sttTimer);
    clearInterval(summaryTimer);
    for (const c of controllers.keys()) c.abort();
    if (active) {
      active.store.stop(active.stream_id, "앱 종료");
      active = null;
    }
    if (importing) {
      importing.store.abortImport(importing.stream_id);
      importing = null;
    }
    for (const s of stores.values()) s.close();
  },
};
parentPort!.on(
  "message",
  async (message: { id: number; method: string; args: any[] }) => {
    try {
      const fn = methods[message.method];
      if (!fn) throw new Error("허용되지 않은 작업입니다.");
      const result = await fn(...message.args);
      parentPort!.postMessage({ id: message.id, result });
    } catch (error) {
      parentPort!.postMessage({ id: message.id, error: readableError(error) });
    }
  },
);
parentPort!.postMessage({ ready: true });
