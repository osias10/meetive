import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  protocol,
  net,
  ipcMain,
  dialog,
  safeStorage,
  shell,
  powerSaveBlocker,
  session,
} from "electron";
import { Worker } from "node:worker_threads";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import type {
  AppState,
  AppEvent,
  CreateMeetingInput,
  SttMode,
} from "../shared/contracts.ts";
import { IMPORT_BLOCK_MAX_BYTES, STT_MODES } from "../shared/contracts.ts";
import { MODEL_MANIFEST } from "../inference/manifest.ts";
import { normalizeVllmUrl, VllmSummaryClient } from "../inference/vllm.ts";
import { summaryConnectionError } from "../shared/summary-errors.ts";
import {
  DEFAULT_WHISPER_MODEL,
  normalizeWhisperModel,
  normalizeWhisperUrl,
  WhisperApiTranscriber,
} from "../inference/whisper-api.ts";
import { whisperConnectionError } from "../shared/whisper-errors.ts";
import { safeFileStem } from "../shared/minutes-document.ts";
import {
  DEFAULT_SUMMARY_INTERVAL_SECONDS,
  isSummaryIntervalSeconds,
  normalizeSummaryInterval,
} from "../shared/summary-settings.ts";

if (process.env.MEETIVE_DATA_DIR) {
  const browserData = join(process.env.MEETIVE_DATA_DIR, "chromium");
  mkdirSync(browserData, { recursive: true });
  app.setPath("userData", browserData);
}
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);
let win: BrowserWindow | null = null;
let worker: Worker;
let workerFailure: Error | undefined;
let sequence = 0;
let power: number | undefined;
let closing = false;
let quitting = false;
const startupEvents: AppEvent[] = [];
const pending = new Map<
  number,
  { resolve: (v: any) => void; reject: (e: Error) => void }
>();
type Prefs = {
  serverUrl: string;
  encryptedKey: string;
  storageDirectory: string;
  storageRoots: string[];
  lastSttMode: SttMode;
  localModelId: string;
  localCompute: string;
  summaryIntervalSeconds: number;
  summaryProvider: "meetive" | "vllm";
  vllmUrl: string;
  vllmModel: string;
  encryptedVllmKey: string;
  whisperUrl: string;
  whisperModel: string;
  encryptedWhisperKey: string;
  whisperPreview: boolean;
};
let prefs: Prefs;
let dataDirectory: string;
let apiKey = "";
let vllmApiKey = "";
let whisperApiKey = "";
function rpc(method: string, ...args: any[]): Promise<any> {
  if (workerFailure) return Promise.reject(workerFailure);
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, method, args });
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });
}
function savePrefs() {
  const path = join(dataDirectory, "settings.json");
  writeFileSync(`${path}.part`, JSON.stringify(prefs, null, 2));
  renameSync(`${path}.part`, path);
}
function validLocalCompute(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "auto" ||
      value === "cpu" ||
      /^vulkan:[A-Za-z0-9._:-]{1,192}$/.test(value))
  );
}
function allowedSender(event: Electron.IpcMainInvokeEvent) {
  if (
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame
  )
    return false;
  const url = event.senderFrame.url;
  return process.env.MEETIVE_DEV_URL
    ? url.startsWith(`${process.env.MEETIVE_DEV_URL}/`)
    : url.startsWith("app://meetive/");
}
const exposed = new Set([
  "getState",
  "getMeeting",
  "viewMeeting",
  "createMeeting",
  "startCapture",
  "appendPcm",
  "stopCapture",
  "pauseCapture",
  "finishCapture",
  "startImport",
  "importPcm",
  "finishImport",
  "cancelImport",
  "editSegment",
  "editItem",
  "requestSummary",
  "approveMeeting",
  "cancelProcessing",
  "retryMeeting",
  "getAudioClip",
  "downloadModel",
  "getMinutesHistory",
  "getMinutesVersion",
]);
function checkUrl(value: string) {
  if (!value) return "";
  const u = new URL(value);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    )
  )
    throw new Error("HTTPS 서버 주소를 입력하세요.");
  return u.toString().replace(/\/$/, "");
}
const validRecordId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 100;
/** Large documents go through a temp file: Chromium rejects URLs over 2 MB. */
const MAX_PRINT_DATA_URL = 1_500_000;
const allowedPrintFiles = new Set<string>();
const printFileKey = (path: string) => resolve(path).toLowerCase();
let printSessionReady = false;
/** In-memory session for minutes rendering: no permissions, no network, only the document itself. */
function printSession() {
  const printing = session.fromPartition("meetive-print");
  if (!printSessionReady) {
    printing.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    printing.setPermissionCheckHandler(() => false);
    printing.webRequest.onBeforeRequest((details, callback) => {
      let allowed = details.url.startsWith("data:");
      if (!allowed && details.url.startsWith("file:"))
        try {
          allowed = allowedPrintFiles.has(printFileKey(fileURLToPath(details.url)));
        } catch {}
      callback({ cancel: !allowed });
    });
    printSessionReady = true;
  }
  return printing;
}
/** Loads a static, script-free HTML document in a hidden sandboxed window for printing. */
async function withMinutesWindow<T>(
  html: string,
  use: (contents: Electron.WebContents) => Promise<T>,
): Promise<T> {
  const view = new BrowserWindow({
    show: false,
    parent: win ?? undefined,
    width: 900,
    height: 1200,
    webPreferences: {
      session: printSession(),
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      webgl: false,
      navigateOnDragDrop: false,
    },
  });
  view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  view.webContents.on("will-navigate", (event) => event.preventDefault());
  let temporary: string | undefined;
  let file: string | undefined;
  try {
    const url = `data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`;
    if (url.length <= MAX_PRINT_DATA_URL) await view.loadURL(url);
    else {
      temporary = mkdtempSync(join(app.getPath("temp"), "meetive-print-"));
      file = join(temporary, "minutes.html");
      writeFileSync(file, html, "utf8");
      allowedPrintFiles.add(printFileKey(file));
      await view.loadFile(file);
    }
    return await use(view.webContents);
  } finally {
    if (!view.isDestroyed()) view.destroy();
    if (file) allowedPrintFiles.delete(printFileKey(file));
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

async function setup() {
  dataDirectory =
    process.env.MEETIVE_DATA_DIR ??
    join(process.env.LOCALAPPDATA ?? app.getPath("userData"), "Meetive");
  mkdirSync(dataDirectory, { recursive: true });
  prefs = {
    serverUrl: "",
    encryptedKey: "",
    storageDirectory: join(dataDirectory, "Meetings"),
    storageRoots: [],
    lastSttMode: "server",
    localModelId: MODEL_MANIFEST.id,
    localCompute: "auto",
    summaryIntervalSeconds: DEFAULT_SUMMARY_INTERVAL_SECONDS,
    summaryProvider: "meetive",
    vllmUrl: "",
    vllmModel: "",
    encryptedVllmKey: "",
    whisperUrl: "",
    whisperModel: DEFAULT_WHISPER_MODEL,
    encryptedWhisperKey: "",
    whisperPreview: false,
  };
  const prefPath = join(dataDirectory, "settings.json");
  if (existsSync(prefPath)) {
    try {
      prefs = { ...prefs, ...JSON.parse(readFileSync(prefPath, "utf8")) };
    } catch {}
  }
  prefs.summaryIntervalSeconds = normalizeSummaryInterval(
    prefs.summaryIntervalSeconds,
  );
  prefs.localCompute = validLocalCompute(prefs.localCompute)
    ? prefs.localCompute
    : "auto";
  prefs.summaryProvider = prefs.summaryProvider === "vllm" ? "vllm" : "meetive";
  if (!STT_MODES.includes(prefs.lastSttMode)) prefs.lastSttMode = "server";
  try {
    prefs.whisperUrl =
      typeof prefs.whisperUrl === "string"
        ? normalizeWhisperUrl(prefs.whisperUrl)
        : "";
  } catch {
    prefs.whisperUrl = "";
  }
  try {
    prefs.whisperModel = normalizeWhisperModel(prefs.whisperModel);
  } catch {
    prefs.whisperModel = DEFAULT_WHISPER_MODEL;
  }
  prefs.whisperPreview = prefs.whisperPreview === true;
  if (prefs.encryptedWhisperKey) {
    try {
      whisperApiKey = safeStorage.decryptString(
        Buffer.from(prefs.encryptedWhisperKey, "base64"),
      );
    } catch {
      whisperApiKey = "";
    }
  }
  try {
    prefs.vllmUrl =
      typeof prefs.vllmUrl === "string" ? normalizeVllmUrl(prefs.vllmUrl) : "";
  } catch {
    prefs.vllmUrl = "";
  }
  prefs.vllmModel =
    typeof prefs.vllmModel === "string" &&
    prefs.vllmModel.length <= 512 &&
    !/[\u0000-\u001f\u007f]/.test(prefs.vllmModel)
      ? prefs.vllmModel.trim()
      : "";
  if (prefs.encryptedVllmKey) {
    try {
      vllmApiKey = safeStorage.decryptString(
        Buffer.from(prefs.encryptedVllmKey, "base64"),
      );
    } catch {
      vllmApiKey = "";
    }
  }
  if (prefs.encryptedKey) {
    try {
      apiKey = safeStorage.decryptString(
        Buffer.from(prefs.encryptedKey, "base64"),
      );
    } catch {
      apiKey = "";
    }
  }
  worker = new Worker(join(__dirname, "worker.cjs"), {
    workerData: {
      appVersion: app.getVersion(),
      dataDirectory,
      storageDirectory: prefs.storageDirectory,
      storageRoots: prefs.storageRoots,
      nativeDirectory: app.isPackaged
        ? join(process.resourcesPath, "native")
        : join(app.getAppPath(), "native", "resources"),
      serverUrl: prefs.serverUrl,
      apiKey,
      lastSttMode: prefs.lastSttMode,
      localModelId: prefs.localModelId,
      localCompute: prefs.localCompute,
      summaryIntervalSeconds: prefs.summaryIntervalSeconds,
      summaryProvider: prefs.summaryProvider,
      vllmUrl: prefs.vllmUrl,
      vllmModel: prefs.vllmModel,
      vllmApiKey,
      whisperUrl: prefs.whisperUrl,
      whisperModel: prefs.whisperModel,
      whisperApiKey,
      whisperPreview: prefs.whisperPreview,
    },
  });
  const ready = new Promise<void>((resolve, reject) => {
    const failed = (cause: Error) => {
      workerFailure = new Error(
        "로컬 저장 작업자가 중단되었습니다. 앱을 다시 실행하세요.",
      );
      reject(cause);
      for (const p of pending.values()) p.reject(workerFailure);
      pending.clear();
      win?.webContents.send("meetive-event", {
        type: "status",
        message: workerFailure.message,
      });
      win?.webContents.send("meetive-event", { type: "stop-requested" });
    };
    worker.on("message", (message) => {
      if (message.ready) resolve();
      if (message.event) {
        if (win) win.webContents.send("meetive-event", message.event);
        else if (message.event.type === "status")
          startupEvents.push(message.event);
      }
      if (message.id) {
        const p = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) p?.reject(new Error(message.error));
        else p?.resolve(message.result);
      }
    });
    worker.on("error", failed);
    worker.on("exit", (code) => {
      if (!quitting && !workerFailure) failed(new Error("Worker exit " + code));
    });
  });
  await ready;
  const rendererRoot = join(__dirname, "renderer");
  protocol.handle("app", (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "meetive" || request.method !== "GET")
      return new Response("Not found", { status: 404 });
    const relative = decodeURIComponent(
      url.pathname === "/" ? "/index.html" : url.pathname,
    );
    const target = resolve(rendererRoot, `.${relative}`);
    if (target !== rendererRoot && !target.startsWith(rendererRoot + sep))
      return new Response("Forbidden", { status: 403 });
    return net.fetch(pathToFileURL(target).toString());
  });
  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      const trusted =
        contents === win?.webContents &&
        (details.requestingUrl.startsWith("app://meetive/") ||
          (!!process.env.MEETIVE_DEV_URL &&
            details.requestingUrl.startsWith(process.env.MEETIVE_DEV_URL)));
      callback(
        trusted &&
          permission === "media" &&
          (!(details as any).mediaTypes ||
            (details as any).mediaTypes.every((x: string) => x === "audio")),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, origin) =>
      contents === win?.webContents &&
      permission === "media" &&
      (origin.startsWith("app://meetive") ||
        (!!process.env.MEETIVE_DEV_URL &&
          origin === process.env.MEETIVE_DEV_URL)),
  );
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1000,
    minHeight: 700,
    title: "Meetive",
    icon: join(app.getAppPath(), "assets", "meetive.png"),
    backgroundColor: "#f4f6fb",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (
      !(process.env.MEETIVE_DEV_URL
        ? url.startsWith(process.env.MEETIVE_DEV_URL + "/")
        : url.startsWith("app://meetive/"))
    )
      event.preventDefault();
  });
  win.on("ready-to-show", () => win?.show());
  win.on("close", (event) => {
    if (closing) return;
    event.preventDefault();
    void (async () => {
      const state = (await rpc("getState")) as AppState;
      if (state.active_stream_id) {
        const answer = await dialog.showMessageBox(win!, {
          type: "question",
          buttons: ["계속 녹음", "녹음 종료 후 닫기"],
          defaultId: 0,
          cancelId: 0,
          title: "녹음 중입니다",
          message: "녹음을 종료하고 앱을 닫을까요?",
        });
        if (answer.response === 0) return;
        win?.webContents.send("meetive-event", { type: "stop-requested" });
        for (let i = 0; i < 100; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (!((await rpc("getState")) as AppState).active_stream_id) {
            closing = true;
            win?.close();
            return;
          }
        }
        await dialog.showMessageBox(win!, {
          type: "warning",
          message:
            "녹음 종료를 기다리고 있습니다. 화면에서 종료 상태를 확인하세요.",
        });
        return;
      }
      if (state.importing_meeting_id) {
        const answer = await dialog.showMessageBox(win!, {
          type: "question",
          buttons: ["계속 첨부", "첨부 취소 후 닫기"],
          defaultId: 0,
          cancelId: 0,
          title: "오디오 파일을 첨부하는 중입니다",
          message:
            "앱을 닫으면 진행 중인 오디오 파일 첨부가 취소됩니다. 닫을까요?",
        });
        if (answer.response === 0) return;
      }
      closing = true;
      win?.close();
    })().catch(() => {
      closing = true;
      win?.close();
    });
  });
  ipcMain.handle("meetive", async (event, method: string, args: any[]) => {
    if (
      !allowedSender(event) ||
      typeof method !== "string" ||
      !Array.isArray(args)
    )
      throw new Error("허용되지 않은 요청입니다.");
    if (method === "getState" && startupEvents.length) {
      const messages = startupEvents.splice(0);
      setImmediate(() =>
        messages.forEach((message) =>
          win?.webContents.send("meetive-event", message),
        ),
      );
    }
    if (method === "saveSettings") {
      const input = args[0];
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("저장할 설정을 확인하세요.");
      const nextPrefs = { ...prefs };
      const patch: Record<string, unknown> = {};
      let nextApiKey = apiKey;
      let nextVllmApiKey = vllmApiKey;
      let nextWhisperApiKey = whisperApiKey;
      if ("summary_provider" in input) {
        if (!["meetive", "vllm"].includes(input.summary_provider))
          throw new Error("요약 연결 방식을 확인하세요.");
        nextPrefs.summaryProvider = input.summary_provider;
        patch.summaryProvider = nextPrefs.summaryProvider;
      }
      if ("vllm_url" in input) {
        if (typeof input.vllm_url !== "string" || input.vllm_url.length > 4096)
          throw new Error("vLLM 서버 주소를 확인하세요.");
        try {
          nextPrefs.vllmUrl = normalizeVllmUrl(input.vllm_url);
        } catch {
          throw new Error("HTTP 또는 HTTPS vLLM 서버 주소를 입력하세요.");
        }
        patch.vllmUrl = nextPrefs.vllmUrl;
      }
      if ("vllm_model" in input) {
        if (
          typeof input.vllm_model !== "string" ||
          input.vllm_model.length > 512 ||
          /[\u0000-\u001f\u007f]/.test(input.vllm_model)
        )
          throw new Error("vLLM 모델 ID를 확인하세요.");
        nextPrefs.vllmModel = input.vllm_model.trim();
        patch.vllmModel = nextPrefs.vllmModel;
      }
      if ("vllm_api_key" in input) {
        if (
          typeof input.vllm_api_key !== "string" ||
          input.vllm_api_key.length > 4096 ||
          /[\u0000-\u0020\u007f-\uffff]/.test(input.vllm_api_key)
        )
          throw new Error("vLLM API 키를 확인하세요.");
        nextVllmApiKey = input.vllm_api_key;
        if (nextVllmApiKey && !safeStorage.isEncryptionAvailable())
          throw new Error("API 키를 안전하게 저장할 수 없습니다.");
        nextPrefs.encryptedVllmKey = nextVllmApiKey
          ? safeStorage.encryptString(nextVllmApiKey).toString("base64")
          : "";
        patch.vllmApiKey = nextVllmApiKey;
      }
      if ("whisper_url" in input) {
        if (
          typeof input.whisper_url !== "string" ||
          input.whisper_url.length > 4096
        )
          throw new Error("원격 Whisper 서버 주소를 확인하세요.");
        try {
          nextPrefs.whisperUrl = normalizeWhisperUrl(input.whisper_url);
        } catch {
          throw new Error(
            "원격 Whisper 서버 주소를 확인하세요. http:// 또는 https:// 주소만 사용할 수 있으며 계정 정보·쿼리·# 부분은 넣을 수 없습니다.",
          );
        }
        patch.whisperUrl = nextPrefs.whisperUrl;
      }
      if ("whisper_model" in input) {
        try {
          nextPrefs.whisperModel = normalizeWhisperModel(input.whisper_model);
        } catch {
          throw new Error("원격 Whisper 모델 이름을 확인하세요.");
        }
        patch.whisperModel = nextPrefs.whisperModel;
      }
      if ("whisper_preview" in input) {
        if (typeof input.whisper_preview !== "boolean")
          throw new Error("실시간 미리보기 설정을 확인하세요.");
        nextPrefs.whisperPreview = input.whisper_preview;
        patch.whisperPreview = nextPrefs.whisperPreview;
      }
      if ("whisper_api_key" in input) {
        if (
          typeof input.whisper_api_key !== "string" ||
          input.whisper_api_key.length > 4096 ||
          /[\u0000-\u0020\u007f-\uffff]/.test(input.whisper_api_key)
        )
          throw new Error("원격 Whisper API 키를 확인하세요.");
        nextWhisperApiKey = input.whisper_api_key;
        if (nextWhisperApiKey && !safeStorage.isEncryptionAvailable())
          throw new Error("API 키를 안전하게 저장할 수 없습니다.");
        nextPrefs.encryptedWhisperKey = nextWhisperApiKey
          ? safeStorage.encryptString(nextWhisperApiKey).toString("base64")
          : "";
        patch.whisperApiKey = nextWhisperApiKey;
      }
      if ("server_url" in input) {
        if (typeof input.server_url !== "string")
          throw new Error("서버 주소를 확인하세요.");
        nextPrefs.serverUrl = checkUrl(input.server_url);
        patch.serverUrl = nextPrefs.serverUrl;
      }
      if ("last_stt_mode" in input) {
        if (!STT_MODES.includes(input.last_stt_mode))
          throw new Error("음성 인식 위치를 확인하세요.");
        nextPrefs.lastSttMode = input.last_stt_mode;
        patch.lastSttMode = nextPrefs.lastSttMode;
      }
      if ("summary_interval_seconds" in input) {
        if (!isSummaryIntervalSeconds(input.summary_interval_seconds))
          throw new Error(
            "자동 요약 주기는 10~600초 사이의 정수로 입력하세요.",
          );
        nextPrefs.summaryIntervalSeconds = input.summary_interval_seconds;
        patch.summaryIntervalSeconds = nextPrefs.summaryIntervalSeconds;
      }
      if ("api_key" in input) {
        if (typeof input.api_key !== "string")
          throw new Error("API 키를 확인하세요.");
        if (input.api_key) {
          if (
            input.api_key.length > 4096 ||
            !safeStorage.isEncryptionAvailable()
          )
            throw new Error("API 키를 안전하게 저장할 수 없습니다.");
          nextApiKey = input.api_key;
          nextPrefs.encryptedKey = safeStorage
            .encryptString(nextApiKey)
            .toString("base64");
          patch.apiKey = nextApiKey;
        }
      }
      const previousPrefs = prefs;
      prefs = nextPrefs;
      try {
        savePrefs();
      } catch (error) {
        prefs = previousPrefs;
        throw error;
      }
      apiKey = nextApiKey;
      vllmApiKey = nextVllmApiKey;
      whisperApiKey = nextWhisperApiKey;
      return rpc("updateSettings", patch);
    }
    if (method === "chooseDirectory") {
      const answer = await dialog.showOpenDialog(win!, {
        properties: ["openDirectory", "createDirectory"],
        title: "새 회의 저장 폴더",
      });
      if (answer.canceled) return null;
      const directory = resolve(answer.filePaths[0]);
      if (directory.startsWith("\\\\"))
        throw new Error("네트워크 드라이브 대신 로컬 폴더를 선택하세요.");
      prefs.storageRoots = [
        ...new Set([...prefs.storageRoots, prefs.storageDirectory, directory]),
      ];
      prefs.storageDirectory = directory;
      savePrefs();
      await rpc("updateSettings", { storageDirectory: directory });
      return directory;
    }
    if (method === "testConnection") {
      try {
        const url = checkUrl(prefs.serverUrl);
        if (!url || !apiKey)
          return { ok: false, message: "서버 주소와 API 키를 입력하세요." };
        const response = await fetch(`${url}/v1/capabilities`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        });
        if (!response.ok)
          return { ok: false, message: `서버 응답: ${response.status}` };
        const body = (await response.json()) as any;
        const stt = [body.stt_audio && "Audio", body.stt_realtime && "Realtime"]
          .filter(Boolean).join(" + ");
        return {
          ok: body.protocol_version === 1,
          message:
            body.protocol_version === 1
              ? `연결됨 · 음성 인식 ${body.stt_ready ? "준비" : "대기"}${stt ? ` (${stt})` : ""} · 요약 ${body.summary_ready ? "준비" : "대기"}`
              : "지원하지 않는 서버 버전입니다.",
        };
      } catch {
        return {
          ok: false,
          message: "서버에 연결할 수 없습니다. 주소와 인증서를 확인하세요.",
        };
      }
    }
    if (method === "testWhisperConnection") {
      if (args.length !== 0) throw new Error("잘못된 연결 확인 요청입니다.");
      try {
        if (!prefs.whisperUrl) throw new Error("WHISPER_URL_REQUIRED");
        const client = new WhisperApiTranscriber({
          serverUrl: prefs.whisperUrl,
          apiKey: whisperApiKey,
          model: prefs.whisperModel,
          timeoutMs: 60000,
        });
        const { format } = await client.testConnection();
        return {
          ok: true,
          message:
            format === "verbose_json"
              ? `연결됨 · 모델 ${client.model} · 구간별 시간 정보 지원`
              : `연결됨 · 모델 ${client.model} · 시간 정보 미지원(회의 단위로 기록)`,
        };
      } catch (error) {
        return { ok: false, message: whisperConnectionError(error) };
      }
    }
    if (method === "listSummaryModels" || method === "testSummaryConnection") {
      try {
        if (!prefs.vllmUrl) throw new Error("VLLM_URL_REQUIRED");
        const client = new VllmSummaryClient({
          serverUrl: prefs.vllmUrl,
          apiKey: vllmApiKey,
          model: prefs.vllmModel,
          timeoutMs: method === "listSummaryModels" ? 15000 : 120000,
        });
        if (method === "listSummaryModels") return await client.listModels();
        if (!prefs.vllmModel) throw new Error("VLLM_MODEL_REQUIRED");
        await client.testConnection();
        return {
          ok: true,
          message: "vLLM 연결됨 · 모델 조회·토큰 계산·JSON 요약 생성 확인",
        };
      } catch (error) {
        const message = summaryConnectionError(error);
        if (method === "listSummaryModels") throw new Error(message);
        return { ok: false, message };
      }
    }
    if (method === "importModel") {
      const chosen = await dialog.showOpenDialog(win!, {
        title: "선택한 음성 인식 모델 파일 가져오기",
        properties: ["openFile"],
        filters: [{ name: "Whisper 모델", extensions: ["bin"] }],
      });
      if (chosen.canceled) return false;
      await rpc("importModel", chosen.filePaths[0], args[0]);
      return true;
    }
    if (method === "selectModel") {
      const settings = await rpc("selectModel", args[0]);
      prefs.localModelId = settings.model_status.selected_model_id;
      savePrefs();
      return settings;
    }
    if (method === "setLocalCompute") {
      if (args.length !== 1 || !validLocalCompute(args[0]))
        throw new Error("지원하는 로컬 연산 장치를 선택하세요.");
      const previous = prefs.localCompute;
      const settings = await rpc("setLocalCompute", args[0]);
      prefs.localCompute = settings.local_compute;
      try {
        savePrefs();
      } catch (error) {
        prefs.localCompute = previous;
        await rpc("setLocalCompute", previous).catch(() => undefined);
        throw error;
      }
      return settings;
    }
    if (method === "refreshLocalDevices" || method === "diagnoseLocalModel") {
      if (args.length !== 0) throw new Error("잘못된 로컬 연산 요청입니다.");
      return rpc(method);
    }
    if (method === "importMeeting") {
      const chosen = await dialog.showOpenDialog(win!, {
        title: "회의 묶음 가져오기",
        properties: ["openFile"],
        filters: [{ name: "Meetive 회의", extensions: ["meetive"] }],
      });
      if (chosen.canceled) return null;
      return rpc("importMeeting", chosen.filePaths[0]);
    }
    if (method === "exportMeeting") {
      const [mid, kind] = args;
      if (!["audio", "transcript", "minutes", "bundle"].includes(kind))
        throw new Error("지원하지 않는 내보내기입니다.");
      let destination: string;
      if (kind === "audio") {
        const chosen = await dialog.showOpenDialog(win!, {
          title: "녹음 내보내기 폴더",
          properties: ["openDirectory", "createDirectory"],
        });
        if (chosen.canceled) return null;
        destination = join(chosen.filePaths[0], `Meetive-${Date.now()}`);
      } else {
        const ext = kind === "bundle" ? "meetive" : "md";
        const chosen = await dialog.showSaveDialog(win!, {
          defaultPath: `Meetive-${kind}.${ext}`,
          filters: [
            {
              name: kind === "bundle" ? "Meetive 회의" : "Markdown",
              extensions: [ext],
            },
          ],
        });
        if (chosen.canceled || !chosen.filePath) return null;
        destination = chosen.filePath;
      }
      return rpc("exportMeeting", mid, kind, destination);
    }
    if (method === "copyMeeting") {
      if (
        args.length !== 2 ||
        !validRecordId(args[0]) ||
        !["minutes", "transcript"].includes(args[1])
      )
        throw new Error("잘못된 복사 요청입니다.");
      const content = (await rpc("copyContent", args[0], args[1])) as {
        text: string;
        html: string;
      };
      await clipboard.write([
        new ClipboardItem({ "text/plain": content.text, "text/html": content.html }),
      ]);
      return;
    }
    if (method === "exportMinutesPdf" || method === "printMinutes") {
      if (
        (args.length !== 2 && args.length !== 3) ||
        !validRecordId(args[0]) ||
        typeof args[1] !== "boolean" ||
        (args.length === 3 && typeof args[2] !== "boolean")
      )
        throw new Error("잘못된 회의록 출력 요청입니다.");
      const printable = (await rpc(
        "minutesDocument",
        args[0],
        args[1],
        args[2] === true,
      )) as {
        title: string;
        html: string;
      };
      if (method === "printMinutes")
        return withMinutesWindow(
          printable.html,
          (contents) =>
            new Promise<boolean>((resolvePrint, rejectPrint) =>
              contents.print(
                { silent: false, printBackground: true },
                (success, reason) => {
                  if (success) resolvePrint(true);
                  else if (/cancel/i.test(reason ?? "")) resolvePrint(false);
                  else rejectPrint(new Error("회의록을 인쇄하지 못했습니다."));
                },
              ),
            ),
        );
      const chosen = await dialog.showSaveDialog(win!, {
        title: "회의록 PDF 저장",
        defaultPath: `${safeFileStem(printable.title)}_회의록.pdf`,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (chosen.canceled || !chosen.filePath) return null;
      const pdf = await withMinutesWindow(printable.html, (contents) =>
        contents.printToPDF({
          pageSize: "A4",
          printBackground: true,
          preferCSSPageSize: true,
        }),
      );
      writeFileSync(chosen.filePath, pdf);
      return chosen.filePath;
    }
    if (method === "openMeetingFolder") {
      return shell.openPath(await rpc("getMeetingDirectory", args[0]));
    }
    if (method === "deleteMeeting") {
      // The renderer asks once, explicitly listing all recording and meeting data.
      const directory = await rpc("detachMeeting", args[0]);
      try {
        await shell.trashItem(directory);
      } catch (error) {
        await rpc("reattachMeeting", directory);
        throw error;
      }
      return;
    }
    if (!exposed.has(method)) throw new Error("허용되지 않은 요청입니다.");
    if (method === "appendPcm") {
      if (!(args[1] instanceof ArrayBuffer) || args[1].byteLength > 16000)
        throw new Error("잘못된 음성 프레임입니다.");
      args[1] = new Uint8Array(args[1]);
    }
    if (
      ["startImport", "finishImport", "cancelImport"].includes(method) &&
      (args.length !== 1 ||
        typeof args[0] !== "string" ||
        args[0].length > 100)
    )
      throw new Error("잘못된 오디오 첨부 요청입니다.");
    if (
      (method === "getMinutesHistory" &&
        (args.length !== 1 || !validRecordId(args[0]))) ||
      (method === "getMinutesVersion" &&
        (args.length !== 2 ||
          !validRecordId(args[0]) ||
          !validRecordId(args[1])))
    )
      throw new Error("잘못된 회의록 이력 요청입니다.");
    if (method === "importPcm") {
      if (
        args.length !== 2 ||
        typeof args[0] !== "string" ||
        args[0].length > 100 ||
        !(args[1] instanceof ArrayBuffer) ||
        args[1].byteLength === 0 ||
        args[1].byteLength > IMPORT_BLOCK_MAX_BYTES ||
        args[1].byteLength % 2
      )
        throw new Error("잘못된 오디오 데이터입니다.");
      args[1] = new Uint8Array(args[1]);
    }
    const result = await rpc(method, ...args);
    if (method === "createMeeting") {
      prefs.lastSttMode = (args[0] as CreateMeetingInput).stt_mode;
      savePrefs();
    }
    if (method === "startCapture" && power === undefined)
      power = powerSaveBlocker.start("prevent-app-suspension");
    if (
      (method === "stopCapture" || method === "pauseCapture") &&
      power !== undefined &&
      !((await rpc("getState")) as AppState).active_stream_id
    ) {
      powerSaveBlocker.stop(power);
      power = undefined;
    }
    return result;
  });
  await win.loadURL(process.env.MEETIVE_DEV_URL ?? "app://meetive/index.html");
  if (process.env.MEETIVE_SMOKE === "1") {
    const state = await rpc("getState");
    console.log(
      JSON.stringify({
        smoke: "ok",
        version: state.version,
        sqlite: true,
        renderer: !win.webContents.isCrashed(),
      }),
    );
    closing = true;
    app.quit();
  }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    win?.show();
    win?.focus();
  });
  app
    .whenReady()
    .then(setup)
    .catch((error) => {
      console.error(
        "STARTUP_FAILED",
        error instanceof Error ? error.message : "unknown",
      );
      app.exit(1);
    });
}
app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting || !worker) return;
  event.preventDefault();
  quitting = true;
  void rpc("shutdown")
    .catch(() => {})
    .finally(() => {
      closing = true;
      void worker.terminate();
      app.quit();
    });
});
