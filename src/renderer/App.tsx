import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type {
  AppState,
  ClientSettings,
  CopyKind,
  CreateMeetingInput,
  ExportKind,
  Meeting,
  MeetingDetail,
  MeetingProcessing,
  SttMode,
  SummaryItem,
  TranscriptSegment,
} from "../shared/contracts";
import { AudioCapture } from "../audio/capture";
import {
  AUDIO_FILE_ACCEPT,
  ImportCancelled,
  importAudioFiles,
  naturalSort,
  type ImportProgress,
} from "../audio/file-import";
import { BrandMark, Icon, type IconName } from "./icons";
import { ModelSettings, modelErrorText } from "./ModelSettings";
import { ComputeSettings } from "./ComputeSettings";
import { SummaryConnectionSettings, SummarySettings } from "./SummarySettings";
import { DEFAULT_SUMMARY_INTERVAL_SECONDS } from "../shared/summary-settings";
import { WhisperSettings } from "./WhisperSettings";
import { NoteCard, kindOrder, kinds } from "./NoteCard";
import { ProcessingStatus } from "./ProcessingStatus";
import {
  speechPercent,
  timeLabel,
  type AttachmentProgress,
  type WaitingFor,
} from "../shared/processing";
import { MinutesHistoryPanel } from "./MinutesHistory";
import { FlowDiagram } from "./FlowDiagram";

const sttModes: Record<
  SttMode,
  { icon: IconName; short: string; long: string; option: string }
> = {
  local: {
    icon: "monitor",
    short: "PC 인식",
    long: "이 PC에서 음성 인식",
    option: "이 PC에서 인식",
  },
  server: {
    icon: "server",
    short: "서버 인식",
    long: "서버에서 음성 인식",
    option: "서버에서 인식",
  },
  openai: {
    icon: "external",
    short: "원격 Whisper",
    long: "원격 Whisper (OpenAI 호환)로 음성 인식",
    option: "원격 Whisper (OpenAI 호환)",
  },
};

const fallbackSettings: ClientSettings = {
  server_url: "",
  has_api_key: false,
  storage_directory: "",
  last_stt_mode: "local",
  summary_interval_seconds: DEFAULT_SUMMARY_INTERVAL_SECONDS,
  summary_provider: "meetive",
  vllm_url: "",
  vllm_model: "",
  has_vllm_api_key: false,
  whisper_url: "",
  whisper_model: "whisper-1",
  has_whisper_api_key: false,
  whisper_preview: false,
  local_compute: "auto",
  local_compute_status: {
    devices: [],
    active_device: "CPU",
    backend: "cpu",
    ready: false,
    reason: null,
    probing: true,
    diagnosing: false,
    last_diagnostic: null,
  },
  model_status: {
    installed: false,
    ready: false,
    model: "한국어 음성 인식 모델",
    progress: null,
    error: null,
    selected_model_id: "whisper-small-q5_1",
    engine_ready: false,
    installing_model: null,
    profiles: [],
  },
  hardware: {
    logical_cores: 0,
    memory_gib: 0,
    recommended_model_id: "whisper-base-q5_1",
  },
};
const UNREADABLE_MEETING =
  "회의 파일을 읽지 못했습니다. 저장 폴더의 디스크 연결을 확인하세요.";
const emptyState: AppState = {
  meetings: [],
  processing: {},
  settings: fallbackSettings,
  active_stream_id: null,
  active_meeting_id: null,
  importing_meeting_id: null,
  version: "",
};

function errorText(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError")
      return "마이크 사용 권한이 필요합니다. Windows의 마이크 개인정보 설정을 확인해 주세요.";
    if (error.name === "NotFoundError")
      return "사용할 수 있는 마이크가 없습니다. 장치를 연결한 뒤 다시 시도해 주세요.";
    if (error.name === "NotReadableError")
      return "마이크를 열지 못했습니다. 다른 앱이 장치를 사용 중인지 확인해 주세요.";
  }
  const value = error instanceof Error ? error.message : String(error);
  return modelErrorText(
    value.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""),
  );
}
function dateLabel(value: string): string {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(new Date(value));
}
function clockLabel(value: string): string {
  return new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}
function meetingStatus(
  meeting: Meeting,
  processing?: MeetingProcessing,
): { label: string; color: string } {
  if (meeting.capture_state === "recording")
    return {
      label:
        meeting.transcription_state === "delayed"
          ? "녹음 중 · 지연 인식"
          : "녹음 중",
      color: "red",
    };
  if (meeting.minutes_state === "approved")
    return { label: "검토 완료", color: "green" };
  if (meeting.error || meeting.transcription_state === "error")
    return { label: "확인 필요", color: "amber" };
  if (meeting.capture_state === "interrupted")
    return { label: "녹음 중단", color: "amber" };
  if (meeting.capture_state === "paused")
    return { label: "일시중지", color: "blue" };
  if ((meeting.speech_cancelled || meeting.minutes_cancelled) && !processing)
    return { label: "처리 취소됨", color: "muted" };
  if (processing?.speech)
    return processing.speech.state === "waiting"
      ? { label: "인식 대기", color: "muted" }
      : {
          label: `음성 인식 ${speechPercent(processing.speech)}%`,
          color: "blue",
        };
  if (meeting.transcription_state === "delayed")
    return { label: "지연 인식", color: "amber" };
  if (meeting.pending_units || meeting.summary_state === "processing")
    return { label: "처리 중", color: "blue" };
  if (meeting.minutes_state === "review_ready")
    return { label: "검토 대기", color: "blue" };
  if (meeting.capture_state === "ready")
    return { label: "시작 전", color: "muted" };
  return { label: "녹음 완료", color: "muted" };
}

function Dialog({
  title,
  description,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () =>
      Array.from(
        container.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea, select, [tabindex="0"]',
        ) || [],
      );
    const input =
      container.current?.querySelector<HTMLElement>("[data-autofocus]");
    (input || focusable()[0])?.focus();
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
      if (event.key === "Tab") {
        const elements = focusable();
        if (event.shiftKey && document.activeElement === elements[0]) {
          event.preventDefault();
          elements.at(-1)?.focus();
        }
        if (!event.shiftKey && document.activeElement === elements.at(-1)) {
          event.preventDefault();
          elements[0]?.focus();
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={container}
        className={`modal${wide ? " modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
      >
        <header className="modal-header">
          <div>
            <h2 id="dialog-title">{title}</h2>
            {description && <p>{description}</p>}
          </div>
          <button className="icon-button" onClick={onClose} title="닫기">
            <Icon name="close" />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

function ModePicker({
  value,
  onChange,
}: {
  value: SttMode;
  onChange: (mode: SttMode) => void;
}) {
  return (
    <div className="mode-picker" role="radiogroup" aria-label="음성 인식 위치">
      <button
        type="button"
        role="radio"
        aria-checked={value === "local"}
        className={`mode-option ${value === "local" ? "selected" : ""}`}
        onClick={() => onChange("local")}
      >
        <span className="mode-symbol">
          <Icon name="monitor" size={22} />
        </span>
        <span>
          <strong>이 PC에서</strong>
          <small>오프라인에서도 자막 생성</small>
        </span>
        <span className="radio-dot">{value === "local" && <i />}</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={value === "server"}
        className={`mode-option ${value === "server" ? "selected" : ""}`}
        onClick={() => onChange("server")}
      >
        <span className="mode-symbol">
          <Icon name="server" size={22} />
        </span>
        <span>
          <strong>서버에서</strong>
          <small>서버의 연산 성능으로 인식</small>
        </span>
        <span className="radio-dot">{value === "server" && <i />}</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={value === "openai"}
        className={`mode-option ${value === "openai" ? "selected" : ""}`}
        onClick={() => onChange("openai")}
      >
        <span className="mode-symbol">
          <Icon name="external" size={22} />
        </span>
        <span>
          <strong>원격 Whisper (OpenAI 호환)</strong>
          <small>직접 지정한 Whisper API 서버로 인식</small>
        </span>
        <span className="radio-dot">{value === "openai" && <i />}</span>
      </button>
    </div>
  );
}

function NewMeetingDialog({
  settings,
  busy,
  importBlocked,
  onClose,
  onCreate,
}: {
  settings: ClientSettings;
  busy: boolean;
  /** Live recording or another attachment is running, so files cannot be attached now. */
  importBlocked: boolean;
  onClose: () => void;
  onCreate: (input: CreateMeetingInput, audioFiles: File[]) => void;
}) {
  const [title, setTitle] = useState("");
  const [audioFiles, setAudioFiles] = useState<File[]>([]);
  const audioInput = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<SttMode>(settings.last_stt_mode);
  const [autoSummary, setAutoSummary] = useState(true);
  const [glossary, setGlossary] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim())
      onCreate({
        title: title.trim(),
        stt_mode: mode,
        auto_summary: autoSummary,
        glossary: [
          ...new Set(
            glossary
              .split(/[,\n]/)
              .map((word) => word.trim())
              .filter(Boolean),
          ),
        ],
      }, importBlocked ? [] : audioFiles);
  };
  return (
    <Dialog
      title="새로운 회의"
      description="대화에 집중할 준비를 해볼까요?"
      onClose={onClose}
    >
      <form onSubmit={submit} className="modal-form new-meeting-form">
        <label className="field-label">
          회의 이름
          <input
            data-autofocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="예: 서비스 기획 주간 회의"
            maxLength={150}
            required
          />
        </label>
        <div className="field-label">
          오디오 파일 첨부 <span className="optional">선택</span>
          <span className="field-hint">
            {importBlocked
              ? "녹음이나 다른 첨부가 끝난 뒤 첨부할 수 있어요."
              : "이미 녹음된 파일로 바로 자막과 회의록을 만들어요. 여러 개는 이름 순서로 이어 붙여요."}
          </span>
          <div className="modal-file-row">
            <button
              type="button"
              className="button subtle small"
              disabled={importBlocked || busy}
              onClick={() => audioInput.current?.click()}
            >
              <Icon name="upload" size={14} />
              {audioFiles.length ? "다시 선택" : "파일 선택"}
            </button>
            {audioFiles.length > 0 && !importBlocked && (
              <>
                <span
                  className="field-hint"
                  title={audioFiles.map((file) => file.name).join("\n")}
                >
                  {audioFiles.length === 1
                    ? audioFiles[0].name
                    : `${audioFiles.length}개 · ${audioFiles.map((file) => file.name).join(" → ")}`}
                </span>
                <button
                  type="button"
                  className="text-clear"
                  onClick={() => setAudioFiles([])}
                  aria-label="첨부할 파일 선택 해제"
                >
                  <Icon name="close" size={13} />
                </button>
              </>
            )}
          </div>
          <input
            ref={audioInput}
            type="file"
            accept={AUDIO_FILE_ACCEPT}
            multiple
            hidden
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length) setAudioFiles(naturalSort(files));
            }}
          />
        </div>
        <fieldset className="plain-fieldset">
          <legend className="field-label">
            음성 인식 위치{" "}
            <span className="field-hint">
              회의가 시작되면 변경할 수 없어요.
            </span>
          </legend>
          <ModePicker value={mode} onChange={setMode} />
        </fieldset>
        {mode === "local" && !settings.model_status.ready && (
          <div className="inline-note amber">
            <Icon name="alert" />
            <span>
              녹음은 먼저 시작할 수 있습니다. 로컬 자막은 설정에서 음성 인식
              모델을 준비한 뒤 생성됩니다.
            </span>
          </div>
        )}
        {mode === "openai" && !settings.whisper_url && (
          <div className="inline-note amber">
            <Icon name="alert" />
            <span>
              원격 Whisper 서버 주소가 없습니다. 녹음은 먼저 시작할 수 있으며,
              설정에서 서버 주소를 저장한 뒤 자막이 생성됩니다.
            </span>
          </div>
        )}
        <label className="switch-row">
          <span>
            <strong>회의 내용을 자동으로 정리</strong>
            <small>온라인일 때 요약·결정사항·할 일을 갱신해요.</small>
          </span>
          <input
            type="checkbox"
            checked={autoSummary}
            onChange={(event) => setAutoSummary(event.target.checked)}
            role="switch"
          />
          <span className="switch" aria-hidden="true" />
        </label>
        <label className="field-label">
          회의 용어 <span className="optional">선택</span>
          <textarea
            rows={2}
            value={glossary}
            onChange={(event) => setGlossary(event.target.value)}
            placeholder="제품명, 인명, 약어를 쉼표로 구분해 주세요."
          />
        </label>
        <div className="privacy-note">
          <Icon name="shield" size={17} />
          <p>
            {mode === "server"
              ? "인식을 위해 음성을 서버로 전송합니다. "
              : mode === "openai"
                ? `인식을 위해 음성을 ${settings.whisper_url || "설정한 원격 Whisper 서버"}로 전송합니다. 외부 서버의 로그·보관 정책이 적용됩니다. `
                : "음성은 이 PC에서만 처리합니다. "}
            {autoSummary &&
              (settings.summary_provider === "vllm"
                ? `자동 정리를 위해 발언 텍스트를 ${settings.vllm_url || "설정한 vLLM 서버"}로 전송합니다. 외부 서버의 로그·보관 정책이 적용됩니다. `
                : "자동 정리를 위해 발언 텍스트를 Meetive 서버로 전송합니다. Meetive 서버는 회의 내용을 보관하지 않습니다. ")}
            녹음과 결과는 이 PC에 저장됩니다.
          </p>
        </div>
        <footer className="modal-footer">
          <button type="button" className="button secondary" onClick={onClose}>
            취소
          </button>
          <button
            className="button primary"
            type="submit"
            disabled={busy || !title.trim()}
          >
            {busy ? "만드는 중…" : "회의 만들기"}
            <Icon name="arrow" size={16} />
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

export default function App() {
  const [app, setApp] = useState<AppState>(emptyState);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  /** The open meeting cannot be read; what is on screen may be out of date. */
  const [detailLost, setDetailLost] = useState(false);
  const [view, setView] = useState<"meetings" | "settings">("meetings");
  const [meetingNavigationOpen, setMeetingNavigationOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [partial, setPartial] = useState<Record<string, string>>({});
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [changingMicrophone, setChangingMicrophone] = useState(false);
  const [level, setLevel] = useState(0);
  const [, setTick] = useState(0);
  const [recording, setRecording] = useState(false);
  const [summaryFilter, setSummaryFilter] = useState<
    "all" | "decision" | "action" | "flow"
  >("all");
  const [transcriptSearch, setTranscriptSearch] = useState("");
  const [editSegment, setEditSegment] = useState<{
    segment: TranscriptSegment;
    text: string;
  } | null>(null);
  const [editItem, setEditItem] = useState<SummaryItem | null>(null);
  const [confirm, setConfirm] = useState<
    "final" | "approve" | "delete" | "cancel-recording" | null
  >(null);
  const [acknowledgeGaps, setAcknowledgeGaps] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioLabel, setAudioLabel] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [output, setOutput] = useState<"pdf" | "print" | null>(null);
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [includeFlow, setIncludeFlow] = useState(false);
  useEffect(() => {
    setHistoryOpen(false);
    setOutput(null);
  }, [selectedId]);
  const [importState, setImportState] = useState<{
    meetingId: string;
    /** File names in upload order (natural sort). */
    files: string[];
    progress: ImportProgress | null;
    cancelling: boolean;
    startedAt: number;
  } | null>(null);
  const importController = useRef<AbortController | null>(null);
  const audioFileInput = useRef<HTMLInputElement>(null);
  const selectedRef = useRef<string | null>(null);
  const captureRef = useRef<AudioCapture | null>(null);
  const captureInfo = useRef<{
    streamId: string;
    meetingId: string;
    started: number;
    baseSamples: number;
  } | null>(null);
  const stoppingRef = useRef<Promise<boolean> | null>(null);
  const stopRef = useRef<(reason?: string) => Promise<boolean>>(
    async () => true,
  );
  const microphoneChangeRef = useRef(false);
  const confirmingRef = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transcripts = useRef<HTMLDivElement>(null);
  const followTranscript = useRef(true);
  const refreshVersion = useRef(0);

  const notify = useCallback((message: string, error = false) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ message, error });
    toastTimer.current = setTimeout(() => setToast(null), error ? 9000 : 4500);
  }, []);
  const refresh = useCallback(async () => {
    if (!window.meetive) {
      setLoading(false);
      return;
    }
    const version = ++refreshVersion.current;
    const state = await window.meetive.getState();
    if (version !== refreshVersion.current) return;
    setApp(state);
    const id = selectedRef.current;
    if (id) {
      const next = await window.meetive.getMeeting(id).catch(() => null);
      if (selectedRef.current === id && version === refreshVersion.current) {
        if (next) setDetail(next);
        setDetailLost(!next);
      }
    }
    setLoading(false);
  }, []);
  const act = useCallback(
    async (key: string, action: () => Promise<void>) => {
      setBusy(key);
      try {
        if (!window.meetive)
          throw new Error("Meetive 데스크톱 앱에서 실행해 주세요.");
        await action();
      } catch (error) {
        notify(errorText(error), true);
      } finally {
        setBusy(null);
      }
    },
    [notify],
  );

  useEffect(() => {
    void refresh().catch((error) => {
      setLoading(false);
      notify(errorText(error), true);
    });
    const timer = setInterval(() => {
      void refresh().catch(() => {});
    }, 3000);
    const off = window.meetive?.onEvent((event) => {
      if (event.type === "stop-requested") void stopRef.current();
      if (event.type === "partial" && event.meeting_id)
        setPartial((old) => ({
          ...old,
          [event.meeting_id!]: event.text || "",
        }));
      if (event.type === "changed") void refresh().catch(() => {});
      if (event.type === "status" && event.message) notify(event.message);
    });
    const connection = () => setOnline(navigator.onLine);
    window.addEventListener("online", connection);
    window.addEventListener("offline", connection);
    return () => {
      clearInterval(timer);
      off?.();
      window.removeEventListener("online", connection);
      window.removeEventListener("offline", connection);
    };
  }, [refresh, notify]);
  useEffect(() => {
    const enumerate = () => {
      void navigator.mediaDevices
        ?.enumerateDevices()
        .then((devices) =>
          setMicrophones(
            devices.filter((device) => device.kind === "audioinput"),
          ),
        )
        .catch(() => {});
    };
    enumerate();
    navigator.mediaDevices?.addEventListener("devicechange", enumerate);
    return () =>
      navigator.mediaDevices?.removeEventListener("devicechange", enumerate);
  }, []);
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setTick((old) => old + 1), 500);
    return () => clearInterval(timer);
  }, [recording]);
  useEffect(() => {
    if (followTranscript.current && transcripts.current)
      transcripts.current.scrollTop = transcripts.current.scrollHeight;
  }, [detail?.segments.length, selectedId ? partial[selectedId] : ""]);
  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  const selectMeeting = async (id: string) => {
    selectedRef.current = id;
    setSelectedId(id);
    setView("meetings");
    setDetail(null);
    setDetailLost(false);
    setTranscriptSearch("");
    setSummaryFilter("all");
    setEditSegment(null);
    setExportOpen(false);
    followTranscript.current = true;
    const next = await window.meetive.getMeeting(id).catch(() => null);
    if (selectedRef.current !== id) return;
    if (next) setDetail(next);
    setDetailLost(!next);
  };
  // Its stored speech is recognized before that of other meetings.
  useEffect(() => {
    void window.meetive?.viewMeeting(selectedId).catch(() => {});
  }, [selectedId]);
  const goHome = () => {
    selectedRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setView("meetings");
    setExportOpen(false);
  };
  const stopRecording = (
    reason?: string,
    mode: "stop" | "pause" = "stop",
    insideAction = false,
  ): Promise<boolean> => {
    if (stoppingRef.current) return stoppingRef.current;
    const info = captureInfo.current;
    const streamId = info?.streamId || app.active_stream_id;
    if (!streamId) return Promise.resolve(true);
    const pending = Promise.resolve().then(async () => {
      if (!insideAction) setBusy("capture");
      let failure = reason;
      try {
        await captureRef.current?.stop();
      } catch (error) {
        failure = errorText(error);
      }
      try {
        if (mode === "pause" && !failure)
          await window.meetive.pauseCapture(streamId);
        else await window.meetive.stopCapture(streamId, failure);
        if (failure) notify(failure, true);
        else if (!insideAction)
          notify(
            mode === "pause"
              ? "녹음을 일시중지했습니다. 이어하기로 계속할 수 있어요."
              : "녹음을 안전하게 저장했습니다.",
          );
        return true;
      } catch (error) {
        notify(errorText(error), true);
        return false;
      } finally {
        captureRef.current = null;
        captureInfo.current = null;
        setRecording(false);
        setLevel(0);
        if (info) setPartial((old) => ({ ...old, [info.meetingId]: "" }));
        stoppingRef.current = null;
        if (!insideAction) setBusy(null);
        await refresh().catch(() => {});
      }
    });
    stoppingRef.current = pending;
    return pending;
  };
  stopRef.current = stopRecording;
  const changeMicrophone = async (nextDeviceId: string) => {
    if (microphoneChangeRef.current || stoppingRef.current) return;
    const audio = captureRef.current;
    if (!audio) {
      setDeviceId(nextDeviceId);
      return;
    }
    microphoneChangeRef.current = true;
    setChangingMicrophone(true);
    try {
      await audio.switchDevice(nextDeviceId || undefined);
      if (captureRef.current === audio && !stoppingRef.current) {
        setDeviceId(nextDeviceId);
        notify("녹음을 유지하면서 마이크를 변경했습니다.");
      }
    } catch (error) {
      if (captureRef.current === audio && !stoppingRef.current)
        notify(`마이크를 변경하지 못했습니다. ${errorText(error)}`, true);
    } finally {
      microphoneChangeRef.current = false;
      setChangingMicrophone(false);
    }
  };
  const finishRecording = () => {
    if (!detail) return;
    void act("capture", async () => {
      await window.meetive.finishCapture(detail.meeting.id);
      await refresh();
      notify("녹음을 완료했습니다. 지금까지의 기록은 보관됩니다.");
    });
  };
  const startRecording = () => {
    if (!detail || busy || stoppingRef.current) return;
    void act("capture", async () => {
      const audio = await AudioCapture.prepare(deviceId || undefined);
      let startedStreamId: string | null = null;
      try {
        const handle = await window.meetive.startCapture(detail.meeting.id);
        startedStreamId = handle.stream_id;
        captureRef.current = audio;
        captureInfo.current = {
          streamId: handle.stream_id,
          meetingId: detail.meeting.id,
          started: performance.now(),
          baseSamples: detail.meeting.total_samples,
        };
        audio.start(
          async (pcm) => {
            await window.meetive.appendPcm(handle.stream_id, pcm);
          },
          setLevel,
          (reason) => {
            void stopRef.current(reason);
          },
        );
        setRecording(true);
        void navigator.mediaDevices
          .enumerateDevices()
          .then((devices) =>
            setMicrophones(
              devices.filter((device) => device.kind === "audioinput"),
            ),
          )
          .catch(() => {});
        await refresh();
      } catch (error) {
        await audio.stop().catch(() => {});
        if (startedStreamId)
          await window.meetive
            .stopCapture(startedStreamId, errorText(error))
            .catch(() => {});
        captureRef.current = null;
        captureInfo.current = null;
        setRecording(false);
        setLevel(0);
        throw error;
      }
    });
  };
  const attachAudioFiles = (files: File[], meetingId: string) => {
    if (!files.length || importController.current || stoppingRef.current)
      return;
    const ordered = naturalSort(files);
    const controller = new AbortController();
    importController.current = controller;
    setImportState({
      meetingId,
      files: ordered.map((file) => file.name),
      progress: null,
      cancelling: false,
      startedAt: Date.now(),
    });
    void (async () => {
      try {
        if (!window.meetive)
          throw new Error("Meetive 데스크톱 앱에서 실행해 주세요.");
        const result = await importAudioFiles({
          files: ordered,
          meetingId,
          bridge: window.meetive,
          signal: controller.signal,
          onProgress: (progress) =>
            setImportState((old) => (old ? { ...old, progress } : old)),
        });
        notify(
          `${result.files > 1 ? `오디오 파일 ${result.files}개` : "오디오 파일"}(${timeLabel(result.samples / 16)})을 첨부했습니다. 자막과 회의록을 차례로 생성합니다.`,
        );
      } catch (error) {
        if (error instanceof ImportCancelled)
          notify("오디오 파일 첨부를 취소했습니다. 회의 기록은 바뀌지 않았습니다.");
        else notify(errorText(error), true);
      } finally {
        // Recognition is known before the attachment step disappears from the screen.
        await refresh().catch(() => {});
        importController.current = null;
        setImportState(null);
      }
    })();
  };
  const cancelAudioImport = () => {
    importController.current?.abort();
    setImportState((old) => (old ? { ...old, cancelling: true } : old));
  };
  const cancelProcessing = () => {
    if (!meeting) return;
    void act("cancel-processing", async () => {
      const stopped = await window.meetive.cancelProcessing(meeting.id);
      await refresh();
      if (!stopped) notify("이미 처리가 끝났습니다.");
    });
  };
  const retryProcessing = () => {
    if (!meeting) return;
    void act("retry", async () => {
      await window.meetive.retryMeeting(meeting.id);
      await refresh();
    });
  };
  const playEvidence = (segment: TranscriptSegment) => {
    if (!detail) return;
    void act(`audio-${segment.id}`, async () => {
      const bytes = await window.meetive.getAudioClip(
        detail.meeting.id,
        segment.id,
      );
      setAudioUrl(
        URL.createObjectURL(
          new Blob([new Uint8Array(bytes).buffer], { type: "audio/wav" }),
        ),
      );
      setAudioLabel(
        `${timeLabel(segment.start_ms)} · ${segment.text.slice(0, 45)}`,
      );
    });
  };
  const focusEvidence = (id: string) => {
    setTranscriptSearch("");
    setHighlight(id);
    setTimeout(
      () =>
        document
          .getElementById(`segment-${id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
      50,
    );
    setTimeout(() => setHighlight(null), 3500);
  };
  const runExport = (kind: ExportKind) => {
    if (!detail) return;
    setExportOpen(false);
    void act("export", async () => {
      const path = await window.meetive.exportMeeting(detail.meeting.id, kind);
      if (path) notify("파일을 내보냈습니다.");
    });
  };
  const copyContent = (kind: CopyKind) => {
    if (!detail) return;
    setExportOpen(false);
    void act("copy", async () => {
      await window.meetive.copyMeeting(detail.meeting.id, kind);
      notify(
        kind === "minutes"
          ? "회의록을 복사했습니다"
          : "녹취록을 복사했습니다",
      );
    });
  };
  const openOutput = (kind: "pdf" | "print") => {
    setExportOpen(false);
    setIncludeTranscript(false);
    setIncludeFlow(false);
    setOutput(kind);
  };
  const runOutput = () => {
    if (!detail || !output) return;
    const kind = output;
    void act("output", async () => {
      if (kind === "pdf") {
        const path = await window.meetive.exportMinutesPdf(
          detail.meeting.id,
          includeTranscript,
          includeFlow,
        );
        setOutput(null);
        if (path) notify("회의록 PDF를 저장했습니다.");
      } else {
        setOutput(null);
        if (
          await window.meetive.printMinutes(
            detail.meeting.id,
            includeTranscript,
            includeFlow,
          )
        )
          notify("회의록 인쇄를 요청했습니다.");
      }
    });
  };
  const performConfirm = () => {
    if (!detail || !confirm || confirmingRef.current) return;
    confirmingRef.current = true;
    const action = confirm;
    void act(action, async () => {
      if (action === "delete" || action === "cancel-recording") {
        if (
          captureInfo.current?.meetingId === detail.meeting.id ||
          app.active_meeting_id === detail.meeting.id
        ) {
          if (!(await stopRecording(undefined, "pause", true)))
            throw new Error(
              "녹음 중단 상태를 확인하지 못했습니다. 기록은 삭제하지 않았습니다.",
            );
          setBusy(action);
        }
        await window.meetive.deleteMeeting(detail.meeting.id);
        goHome();
        setAudioUrl(null);
        notify(
          action === "cancel-recording"
            ? "녹음을 취소하고 이 회의의 기록을 휴지통으로 이동했습니다."
            : "회의 기록을 휴지통으로 이동했습니다.",
        );
      }
      if (action === "final") {
        await window.meetive.requestSummary(
          detail.meeting.id,
          true,
          acknowledgeGaps,
        );
        notify("최종 회의록 정리를 요청했습니다.");
      }
      if (action === "approve") {
        await window.meetive.approveMeeting(
          detail.meeting.id,
          detail.meeting.summary_revision,
          acknowledgeGaps,
        );
        notify("회의록 검토를 완료했습니다.");
      }
      setConfirm(null);
      await refresh();
    }).finally(() => {
      confirmingRef.current = false;
    });
  };

  const meeting = detail?.meeting;
  const activeMeeting = app.meetings.find(
    (entry) => entry.id === app.active_meeting_id,
  );
  const isThisRecording = Boolean(
    meeting &&
    (captureInfo.current?.meetingId === meeting.id ||
      app.active_meeting_id === meeting.id),
  );
  const canResume =
    meeting?.capture_state === "paused" ||
    meeting?.capture_state === "interrupted";
  const anyImport = Boolean(importState || app.importing_meeting_id);
  const isThisImporting = Boolean(
    meeting &&
    (importState?.meetingId === meeting.id ||
      app.importing_meeting_id === meeting.id),
  );
  const processing =
    meeting && !isThisRecording ? app.processing[meeting.id] : undefined;
  /** All audio went through recognition, yet not one utterance came back. */
  const nothingHeard =
    meeting?.transcription_state === "complete" &&
    meeting.total_samples > 0 &&
    !detail?.segments.length;
  /** A recording shows its own progress; earlier cancelled speech has its notice later. */
  const cancelled =
    !isThisRecording &&
    Boolean(meeting?.speech_cancelled || meeting?.minutes_cancelled);
  /** Newer audio of the same meeting may still be recognized. */
  const speechStopped =
    !isThisRecording &&
    Boolean(meeting?.speech_cancelled) &&
    !processing?.speech &&
    !isThisImporting;
  const attachment: AttachmentProgress | null =
    importState && importState.meetingId === meeting?.id
      ? {
          phase: importState.cancelling
            ? "cancelling"
            : (importState.progress?.phase ?? "preparing"),
          fraction: importState.progress?.fraction ?? 0,
          fileIndex: importState.progress?.fileIndex ?? 1,
          fileCount: importState.files.length,
          fileName: importState.progress?.fileName ?? importState.files[0]!,
          startedAt: importState.startedAt,
        }
      : null;
  const elapsed = meeting
    ? captureInfo.current?.meetingId === meeting.id
      ? captureInfo.current.baseSamples / 16 +
        performance.now() -
        captureInfo.current.started
      : meeting.total_samples / 16
    : 0;
  const filteredMeetings = app.meetings.filter((entry) =>
    entry.title.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
  );
  const totalHours =
    app.meetings.reduce((sum, entry) => sum + entry.total_samples, 0) /
    16000 /
    3600;
  const needsAttention = app.meetings.filter(
    (entry) =>
      entry.minutes_state !== "approved" && entry.capture_state !== "ready",
  ).length;
  const hasGaps = Boolean(
    detail &&
    (detail.gaps.length ||
      detail.meeting.pending_units ||
      detail.meeting.transcription_state === "error"),
  );
  const latestSnapshot = detail?.snapshots.toSorted(
    (a, b) => b.revision - a.revision,
  )[0];
  const visibleSegments =
    detail?.segments.filter((segment) =>
      segment.text
        .toLocaleLowerCase()
        .includes(transcriptSearch.toLocaleLowerCase()),
    ) || [];
  const itemCount =
    detail?.items.filter((item) => !item.invalidated).length || 0;
  const inferenceSetupNeeded =
    meeting &&
    (meeting.stt_mode === "local"
      ? !app.settings.model_status.ready
      : meeting.stt_mode === "openai"
        ? !app.settings.whisper_url
        : !app.settings.server_url || !app.settings.has_api_key);
  const summarySetupNeeded =
    meeting &&
    (meeting.auto_summary || meeting.summary_requested) &&
    (app.settings.summary_provider === "vllm"
      ? !app.settings.vllm_url || !app.settings.vllm_model
      : !app.settings.server_url || !app.settings.has_api_key);

  const { model_status: models, local_compute_status: device } = app.settings;
  const waitingFor: WaitingFor = inferenceSetupNeeded
    ? "setup"
    : models.installing_model
      ? "model"
      : device.probing || device.diagnosing
        ? "device"
        : app.active_meeting_id && app.active_meeting_id !== meeting?.id
          ? "recording"
          : Object.entries(app.processing).some(
                ([id, work]) =>
                  id !== meeting?.id && work.speech?.state === "running",
              )
            ? "stored"
            : null;

  const meetingView = view === "meetings" && Boolean(selectedId);
  const deleting = confirm === "delete" || confirm === "cancel-recording";

  return (
    <div
      className={`app-shell${meetingView ? " meeting-view" : ""}${meetingNavigationOpen ? " navigation-open" : ""}`}
    >
      <aside className="sidebar" id="workspace-navigation">
        <button
          className="brand"
          onClick={goHome}
          aria-label="Meetive 회의 목록"
        >
          <BrandMark />
          <span>
            meetive<span className="brand-dot">.</span>
          </span>
        </button>
        <div className="workspace-label">MY WORKSPACE</div>
        <button
          className={`nav-item ${view === "meetings" ? "active" : ""}`}
          onClick={goHome}
          aria-label="회의 기록"
          title="회의 기록"
        >
          <Icon name="folder" />
          <span>회의 기록</span>
          <span className="nav-count">{app.meetings.length}</span>
        </button>
        <button
          className="sidebar-new"
          onClick={() => setCreateOpen(true)}
          aria-label="새 회의 만들기"
          title="새 회의 만들기"
        >
          <Icon name="plus" size={17} />
          <span>새 회의 만들기</span>
        </button>
        <div className="sidebar-recent">
          <div className="workspace-label">최근 회의</div>
          {app.meetings.slice(0, 5).map((entry) => (
            <button
              key={entry.id}
              className={`recent-item ${selectedId === entry.id && view === "meetings" ? "selected" : ""}`}
              onClick={() => void selectMeeting(entry.id)}
            >
              <span
                className={`tiny-dot ${entry.capture_state === "recording" ? "recording-dot" : ""}`}
              />
              <span>{entry.title}</span>
            </button>
          ))}
          {!app.meetings.length && (
            <p className="sidebar-empty">회의를 시작하면 여기에 표시돼요.</p>
          )}
        </div>
        <div className="sidebar-bottom">
          {activeMeeting && (
            <button
              className="active-recording"
              onClick={() => void selectMeeting(activeMeeting.id)}
              aria-label={`녹음 중인 회의: ${activeMeeting.title}`}
              title={`녹음 중인 회의: ${activeMeeting.title}`}
            >
              <span className="recording-dot tiny-dot" />
              <span>
                <strong>지금 녹음 중</strong>
                <small>{activeMeeting.title}</small>
              </span>
              <Icon name="chevron" size={15} />
            </button>
          )}
          <div className="local-promise">
            <span className="promise-icon">
              <Icon name="shield" size={20} />
            </span>
            <strong>내 기록은, 내 PC에.</strong>
            <p>
              녹음부터 회의록까지
              <br />이 컴퓨터에 보관합니다.
            </p>
            <span>
              자동 삭제 없음
              <Icon name="check" size={12} />
            </span>
          </div>
          <button
            className={`nav-item settings-nav ${view === "settings" ? "active" : ""}`}
            onClick={() => setView("settings")}
            aria-label="설정"
            title="설정"
          >
            <Icon name="settings" />
            <span>설정</span>
            {app.version && <small>v{app.version}</small>}
          </button>
          <div className="profile">
            <span className="avatar">
              <Icon name="monitor" size={18} />
            </span>
            <span>
              <strong>로컬 워크스페이스</strong>
              <small>이 PC에 저장 중</small>
            </span>
            <span className="profile-dot" />
          </div>
        </div>
      </aside>

      <main className="main-content">
        <div className="topbar">
          <div className="breadcrumbs">
            {meetingView && (
              <button
                className="icon-button navigation-toggle"
                onClick={() => setMeetingNavigationOpen((open) => !open)}
                aria-expanded={meetingNavigationOpen}
                aria-controls="workspace-navigation"
                aria-label={meetingNavigationOpen ? "메뉴 접기" : "메뉴 펼치기"}
                title={meetingNavigationOpen ? "메뉴 접기" : "메뉴 펼치기"}
              >
                <Icon
                  name={meetingNavigationOpen ? "back" : "chevron"}
                  size={17}
                />
              </button>
            )}
            <span>워크스페이스</span>
            <Icon name="chevron" size={13} />
            <span>
              {view === "settings"
                ? "설정"
                : selectedId
                  ? "회의 상세"
                  : "회의 기록"}
            </span>
          </div>
          <div className="topbar-right">
            <span
              className={`connection-indicator ${online ? "" : "is-offline"}`}
            >
              <Icon name={online ? "wifi" : "offline"} size={14} />
              {online ? "온라인" : "오프라인"}
            </span>
            <span className="local-label">
              <Icon name="lock" size={13} />
              로컬 보관
            </span>
          </div>
        </div>
        {!window.meetive && (
          <div className="desktop-banner">
            <Icon name="monitor" size={16} />
            녹음과 로컬 저장은 Meetive 데스크톱 앱에서 사용할 수 있습니다.
          </div>
        )}
        {view === "settings" ? (
          <SettingsPage
            settings={app.settings}
            active={Boolean(app.active_stream_id)}
            busy={busy}
            act={act}
            refresh={refresh}
            notify={notify}
          />
        ) : !selectedId ? (
          <div className="library-page">
            <header className="page-heading">
              <div>
                <div className="eyebrow">YOUR CONVERSATIONS, KEPT CLOSE</div>
                <h1>
                  좋은 대화의 다음을 기록하세요<span>.</span>
                </h1>
                <p>함께 나눈 이야기와 결정, 놓치지 않고 이어갈 수 있도록.</p>
              </div>
              <button
                className="button primary new-meeting-button"
                onClick={() => setCreateOpen(true)}
              >
                <Icon name="plus" size={18} />새 회의
              </button>
            </header>
            <div className="overview-strip">
              <div>
                <span className="stat-icon blue">
                  <Icon name="folder" size={20} />
                </span>
                <span>
                  <small>보관 중인 회의</small>
                  <strong>
                    {app.meetings.length}
                    <em>개</em>
                  </strong>
                </span>
              </div>
              <div>
                <span className="stat-icon sand">
                  <Icon name="headphones" size={20} />
                </span>
                <span>
                  <small>함께한 시간</small>
                  <strong>
                    {totalHours < 1
                      ? Math.round(totalHours * 60)
                      : totalHours.toFixed(1)}
                    <em>{totalHours < 1 ? "분" : "시간"}</em>
                  </strong>
                </span>
              </div>
              <div>
                <span className="stat-icon mint">
                  <Icon name="checklist" size={20} />
                </span>
                <span>
                  <small>검토할 회의</small>
                  <strong>
                    {needsAttention}
                    <em>개</em>
                  </strong>
                </span>
              </div>
              <div className="overview-note">
                <Icon name="shield" size={18} />
                <span>
                  이 PC에 차곡차곡
                  <br />
                  <strong>나만의 회의 아카이브</strong>
                </span>
              </div>
            </div>
            <section className="library-section">
              <div className="section-toolbar">
                <div className="section-title">
                  <h2>회의 기록</h2>
                  <span>{filteredMeetings.length}</span>
                </div>
                <div className="toolbar-actions">
                  <label className="search-field">
                    <Icon name="search" size={16} />
                    <input
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="회의 이름 검색"
                      aria-label="회의 이름 검색"
                    />
                    {search && (
                      <button
                        className="text-clear"
                        onClick={() => setSearch("")}
                        aria-label="검색 지우기"
                      >
                        <Icon name="close" size={13} />
                      </button>
                    )}
                  </label>
                  <button
                    className="button subtle small"
                    disabled={busy === "import"}
                    onClick={() =>
                      void act("import", async () => {
                        const id = await window.meetive.importMeeting();
                        await refresh();
                        if (id) await selectMeeting(id);
                      })
                    }
                  >
                    <Icon name="upload" size={16} />
                    가져오기
                  </button>
                </div>
              </div>
              {loading ? (
                <div className="loading-block">
                  <span className="spinner" />
                  기록을 불러오는 중
                </div>
              ) : filteredMeetings.length ? (
                <div className="meeting-grid">
                  {filteredMeetings.map((entry) => {
                    const status = meetingStatus(
                      entry,
                      app.processing[entry.id],
                    );
                    return (
                      <button
                        className="meeting-card"
                        key={entry.id}
                        onClick={() => void selectMeeting(entry.id)}
                      >
                        <div className="meeting-card-top">
                          <span className="meeting-file-icon">
                            <Icon name="file" size={21} />
                          </span>
                          <span className={`badge ${status.color}`}>
                            {entry.capture_state === "recording" && (
                              <i className="tiny-dot" />
                            )}
                            {status.label}
                          </span>
                        </div>
                        <h3>{entry.title}</h3>
                        <p>
                          {dateLabel(entry.created_at)}
                          <span>·</span>
                          {clockLabel(entry.created_at)}
                        </p>
                        <div className="meeting-card-bottom">
                          <span>
                            <Icon name="clock" size={13} />
                            {timeLabel(entry.total_samples / 16)}
                          </span>
                          <span>
                            <Icon
                              name={sttModes[entry.stt_mode].icon}
                              size={13}
                            />
                            {sttModes[entry.stt_mode].short}
                          </span>
                          <Icon name="arrow" size={17} />
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="library-empty">
                  <div className="empty-illustration">
                    <div className="illustration-sheet">
                      <span />
                      <span />
                      <span />
                      <span />
                    </div>
                    <span className="illustration-mic">
                      <Icon name={search ? "search" : "mic"} size={29} />
                    </span>
                    <i className="illustration-spark one" />
                    <i className="illustration-spark two" />
                  </div>
                  <h3>
                    {search
                      ? "일치하는 회의가 없어요"
                      : "첫 번째 이야기를 남겨보세요"}
                  </h3>
                  <p>
                    {search
                      ? "다른 이름으로 검색하거나 검색어를 지워보세요."
                      : "녹음을 시작하면 대화가 자막으로, 자막이 회의록으로 이어집니다."}
                  </p>
                  {!search && (
                    <button
                      className="button primary"
                      onClick={() => setCreateOpen(true)}
                    >
                      <Icon name="plus" size={17} />첫 회의 만들기
                    </button>
                  )}
                  <span className="empty-footnote">
                    <Icon name="lock" size={12} />
                    모든 기록은 이 PC에 안전하게 보관돼요.
                  </span>
                </div>
              )}
            </section>
            <div className="library-footer">
              <span className="footer-wordmark">meetive.</span>
              <span>대화에 집중하세요. 기록은 여기 남겨둘게요.</span>
              <span>LOCAL BY DEFAULT</span>
            </div>
          </div>
        ) : (!detail || !meeting) && detailLost ? (
          <div className="loading-block" role="alert">
            <Icon name="alert" size={18} />
            {UNREADABLE_MEETING}
            <button className="button secondary small" onClick={goHome}>
              회의 목록으로
            </button>
          </div>
        ) : !detail || !meeting ? (
          <div className="loading-block">
            <span className="spinner" />
            회의를 불러오는 중
          </div>
        ) : (
          <div className="meeting-page">
            <header className="meeting-heading">
              <button
                className="icon-button back-button"
                title="회의 목록으로"
                onClick={goHome}
              >
                <Icon name="back" />
              </button>
              <div className="meeting-heading-title">
                <div className="meeting-heading-meta">
                  <span>{dateLabel(meeting.created_at)}</span>
                  <span
                    className={`badge ${meetingStatus(meeting, processing).color}`}
                  >
                    {meetingStatus(meeting, processing).label}
                  </span>
                </div>
                <h1>{meeting.title}</h1>
                <p>
                  <Icon name={sttModes[meeting.stt_mode].icon} size={13} />
                  {sttModes[meeting.stt_mode].long}
                  <span>·</span>
                  {meeting.auto_summary ? "자동 정리 켜짐" : "자동 정리 꺼짐"}
                </p>
              </div>
              <div className="meeting-actions">
                <button
                  className="icon-button"
                  title="녹음 보관 폴더 열기"
                  onClick={() =>
                    void act("folder", async () => {
                      await window.meetive.openMeetingFolder(meeting.id);
                    })
                  }
                >
                  <Icon name="folder" />
                </button>
                <div className="menu-container">
                  <button
                    className="button secondary small"
                    onClick={() => setExportOpen(!exportOpen)}
                  >
                    <Icon name="download" size={15} />
                    내보내기
                    <Icon name="chevron" className="rotate-90" size={12} />
                  </button>
                  {exportOpen && (
                    <div className="dropdown-menu">
                      {(
                        [
                          ["audio", "녹음 파일", "headphones"],
                          ["transcript", "녹취록", "file"],
                          ["minutes", "회의록 Markdown", "book"],
                          ["bundle", "전체 회의 백업", "folder"],
                        ] as [ExportKind, string, IconName][]
                      ).map(([key, label, icon]) => (
                        <button key={key} onClick={() => runExport(key)}>
                          <Icon name={icon} size={16} />
                          {label}
                        </button>
                      ))}
                      <button onClick={() => openOutput("pdf")}>
                        <Icon name="file" size={16} />
                        회의록 PDF
                      </button>
                      <button onClick={() => openOutput("print")}>
                        <Icon name="printer" size={16} />
                        회의록 인쇄
                      </button>
                      <hr />
                      <button
                        disabled={busy === "copy"}
                        onClick={() => copyContent("minutes")}
                      >
                        <Icon name="copy" size={16} />
                        회의록 복사
                      </button>
                      <button
                        disabled={busy === "copy"}
                        onClick={() => copyContent("transcript")}
                      >
                        <Icon name="copy" size={16} />
                        녹취록 복사
                      </button>
                      <hr />
                      <button
                        className="danger-text"
                        disabled={isThisRecording}
                        onClick={() => {
                          setExportOpen(false);
                          setConfirm("delete");
                        }}
                      >
                        <Icon name="trash" size={16} />
                        회의 삭제
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>
            <div
              className={`capture-bar ${isThisRecording ? "is-recording" : ""}`}
            >
              <div className="capture-indicator">
                <span
                  className={`capture-circle ${isThisRecording ? "recording" : ""}`}
                >
                  <Icon name="mic" size={21} />
                </span>
                <div>
                  <span
                    className="capture-label"
                    title={
                      importState?.meetingId === meeting.id
                        ? importState.files.join("\n")
                        : undefined
                    }
                  >
                    {isThisImporting
                      ? attachment?.phase === "cancelling"
                        ? "첨부를 취소하는 중…"
                        : "오디오 파일을 첨부하는 중이에요"
                      : isThisRecording
                      ? meeting.transcription_state === "delayed"
                        ? "녹음 중 · 자막은 지연 인식 중"
                        : "대화를 기록하고 있어요"
                      : meeting.capture_state === "ready"
                        ? "회의를 시작할 준비가 됐어요"
                        : meeting.capture_state === "paused"
                          ? "일시중지 · 이어서 녹음할 수 있어요"
                          : meeting.capture_state === "interrupted"
                            ? "녹음 중단 · 마이크를 확인해 주세요"
                            : "녹음이 보관되어 있어요"}
                  </span>
                  <span className="capture-time">
                    {timeLabel(elapsed)}
                    <small>
                      {isThisRecording ? "녹음 중" : "총 녹음 시간"}
                    </small>
                  </span>
                </div>
              </div>
              <div className="capture-controls">
                <div
                  className="level-meter"
                  aria-label={`마이크 입력 레벨 ${Math.round(level * 100)}퍼센트`}
                >
                  {Array.from({ length: 15 }, (_, index) => (
                    <i
                      key={index}
                      className={
                        isThisRecording &&
                        index < Math.min(15, Math.ceil(Math.sqrt(level) * 28))
                          ? "lit"
                          : ""
                      }
                      style={{
                        height: `${8 + Math.sin(index * 0.8) ** 2 * 19}px`,
                      }}
                    />
                  ))}
                </div>
                <label className="mic-select">
                  <Icon name="mic" size={14} />
                  <select
                    value={deviceId}
                    disabled={
                      changingMicrophone || busy === "capture" || deleting
                    }
                    onChange={(event) =>
                      void changeMicrophone(event.target.value)
                    }
                    aria-label="녹음 마이크"
                    title={
                      changingMicrophone
                        ? "마이크 변경 중"
                        : "녹음 중에도 마이크를 변경할 수 있습니다"
                    }
                  >
                    <option value="">기본 마이크</option>
                    {deviceId &&
                      !microphones.some(
                        (device) => device.deviceId === deviceId,
                      ) && (
                        <option value={deviceId} disabled>
                          연결이 끊긴 마이크
                        </option>
                      )}
                    {microphones
                      .filter((device) => device.deviceId !== "default")
                      .map((device, index) => (
                        <option value={device.deviceId} key={device.deviceId}>
                          {device.label || `마이크 ${index + 1}`}
                        </option>
                      ))}
                  </select>
                </label>
                {isThisRecording ? (
                  <>
                    <button
                      className="button secondary"
                      disabled={busy === "capture" || confirmingRef.current}
                      onClick={() => void stopRecording(undefined, "pause")}
                    >
                      <Icon name="pause" size={14} />
                      일시중지
                    </button>
                    <button
                      className="button stop-button"
                      disabled={busy === "capture" || confirmingRef.current}
                      onClick={() => void stopRecording()}
                    >
                      <Icon name="stop" size={14} />
                      {busy === "capture" ? "저장 중…" : "녹음 종료"}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="button primary"
                      disabled={
                        Boolean(busy) ||
                        Boolean(app.active_stream_id) ||
                        anyImport ||
                        meeting.capture_state === "stopped"
                      }
                      onClick={startRecording}
                    >
                      <Icon name="mic" size={16} />
                      {busy === "capture"
                        ? "준비 중…"
                        : canResume
                          ? "이어하기"
                          : meeting.capture_state === "stopped"
                            ? "녹음 완료"
                            : "녹음 시작"}
                    </button>
                    {canResume && (
                      <button
                        className="button secondary"
                        disabled={Boolean(busy) || isThisImporting}
                        onClick={finishRecording}
                      >
                        <Icon name="stop" size={14} />
                        녹음 완료
                      </button>
                    )}
                    {meeting.capture_state !== "stopped" && (
                      <button
                        className="button secondary"
                        disabled={
                          Boolean(busy) ||
                          Boolean(app.active_stream_id) ||
                          anyImport ||
                          deleting
                        }
                        onClick={() => audioFileInput.current?.click()}
                        title="이미 녹음된 오디오 파일로 자막과 회의록을 만듭니다"
                      >
                        <Icon name="upload" size={14} />
                        오디오 파일 첨부
                      </button>
                    )}
                    <input
                      ref={audioFileInput}
                      type="file"
                      accept={AUDIO_FILE_ACCEPT}
                      multiple
                      hidden
                      aria-hidden="true"
                      tabIndex={-1}
                      onChange={(event) => {
                        const files = Array.from(event.target.files ?? []);
                        event.target.value = "";
                        attachAudioFiles(files, meeting.id);
                      }}
                    />
                  </>
                )}
                {(isThisRecording || canResume) && (
                  <button
                    className="button subtle danger-text"
                    disabled={Boolean(busy) || isThisImporting}
                    onClick={() => setConfirm("cancel-recording")}
                    title="이 회의의 녹음과 모든 기록 삭제"
                  >
                    <Icon name="trash" size={14} />
                    녹음 취소
                  </button>
                )}
              </div>
            </div>
            <ProcessingStatus
              attachment={attachment}
              processing={processing}
              waitingFor={waitingFor}
              withMinutes={meeting.auto_summary || meeting.summary_requested}
              cancelling={busy === "cancel-processing"}
              onCancel={attachment ? cancelAudioImport : cancelProcessing}
            />
            <div
              className="meeting-notices"
              role="region"
              aria-label="회의 상태 안내"
              tabIndex={0}
              // A notice may appear under the pointer in place of the cancel button;
              // the second click of a double click must not press its button.
              onClickCapture={(event) => {
                if (event.detail > 1) event.stopPropagation();
              }}
            >
              {importState?.meetingId === meeting.id &&
                importState.files.length > 1 && (
                  <div
                    className="meeting-notice"
                    role="status"
                    aria-label="오디오 파일 첨부 순서"
                  >
                    <Icon name="upload" size={16} />
                    <span>
                      첨부 순서 ·{" "}
                      {importState.files.map((name, index) => (
                        <span key={`${index}-${name}`}>
                          {index ? " → " : ""}
                          {importState.progress?.fileIndex === index + 1 ? (
                            <strong>
                              {index + 1}. {name}
                            </strong>
                          ) : (
                            `${index + 1}. ${name}`
                          )}
                        </span>
                      ))}
                    </span>
                  </div>
                )}
              {inferenceSetupNeeded && (
                <div className="meeting-notice amber">
                  <Icon name="settings" size={16} />
                  <span>
                    {meeting.stt_mode === "local"
                      ? "로컬 음성 인식 모델이 준비되지 않았습니다. 녹음은 계속 보관되며 모델 준비 후 자막을 생성할 수 있습니다."
                      : meeting.stt_mode === "openai"
                        ? "원격 Whisper 서버 주소가 필요합니다. 녹음은 이 PC에 보관되며 서버 설정 후 인식할 수 있습니다."
                        : "추론 서버 주소와 API 키가 필요합니다. 녹음은 이 PC에 보관되며 서버 설정 후 인식할 수 있습니다."}
                  </span>
                  <button onClick={() => setView("settings")}>
                    설정 열기
                    <Icon name="arrow" size={12} />
                  </button>
                </div>
              )}
              {summarySetupNeeded && (
                <div
                  className="meeting-notice amber"
                  role="status"
                  aria-label="요약 연결 설정 필요"
                >
                  <Icon name="settings" size={16} />
                  <span>
                    {app.settings.summary_provider === "vllm"
                      ? !app.settings.vllm_url
                        ? "요약 설정 필요 · vLLM 서버 주소와 모델을 확인하세요."
                        : "요약 설정 필요 · vLLM 모델을 선택하세요."
                      : "요약 설정 필요 · Meetive 서버 주소와 API 키를 확인하세요."}
                  </span>
                  <button onClick={() => setView("settings")}>
                    요약 설정 열기
                    <Icon name="arrow" size={12} />
                  </button>
                </div>
              )}
              {cancelled && (
                <div
                  className="meeting-notice"
                  role="status"
                  aria-label="처리 취소됨"
                >
                  <Icon name="pause" size={16} />
                  <span>
                    {meeting.speech_cancelled && !speechStopped
                      ? "이전에 취소한 구간은 인식하지 않은 채로 남아 있습니다."
                      : meeting.speech_cancelled
                        ? `음성 인식을 취소했습니다. 녹음${detail.segments.length ? "과 지금까지 인식한 대화는" : "은"} 그대로 보관되어 있습니다.`
                        : "회의록 정리를 취소했습니다. 녹음과 대화 기록은 그대로 보관되어 있습니다."}
                  </span>
                  <button onClick={retryProcessing} disabled={busy === "retry"}>
                    이어서 처리
                    <Icon name="arrow" size={12} />
                  </button>
                </div>
              )}
              {detailLost && !deleting && (
                <div className="meeting-notice amber" role="alert">
                  <Icon name="alert" size={16} />
                  <span>
                    {UNREADABLE_MEETING} 지금 보이는 내용은 마지막으로 읽은
                    기록입니다.
                  </span>
                </div>
              )}
              {((!online &&
                !inferenceSetupNeeded &&
                (!cancelled || processing)) ||
                meeting.error ||
                detail.gaps.length > 0) && (
                <div
                  className={`meeting-notice ${meeting.error || detail.gaps.length ? "amber" : ""}`}
                >
                  <Icon
                    name={
                      meeting.error || detail.gaps.length ? "alert" : "offline"
                    }
                    size={16}
                  />
                  <span>
                    {meeting.error ||
                      (detail.gaps.length
                        ? `수집이 중단된 구간 ${detail.gaps.length}개가 있습니다. 회의록 검토 때 확인해 주세요.`
                        : meeting.stt_mode === "local"
                          ? "오프라인입니다. 녹음과 로컬 자막은 계속되며, 요약은 연결 후 진행됩니다."
                          : "오프라인입니다. 녹음은 보관되며, 서버 자막과 요약은 연결 후 진행됩니다.")}
                  </span>
                  {(meeting.error || meeting.pending_units > 0) &&
                    !cancelled && (
                      <button
                        onClick={retryProcessing}
                        disabled={busy === "retry"}
                      >
                        다시 시도
                        <Icon name="refresh" size={12} />
                      </button>
                    )}
                </div>
              )}
              {isThisRecording &&
                meeting.transcription_state === "delayed" &&
                !inferenceSetupNeeded && (
                  <div className="meeting-notice amber" role="status">
                    <Icon name="clock" size={16} />
                    <span>
                      음성 인식이 대화 속도를 따라가지 못하고 있어요. 녹음은
                      계속 보관하며, 자막은 순서대로 늦게 표시됩니다.
                    </span>
                  </div>
                )}
            </div>
            <div className="meeting-workspace">
              <section className="transcript-panel">
                <div className="panel-heading">
                  <div>
                    <Icon name="file" size={17} />
                    <h2>대화 기록</h2>
                    <span className="count-pill">{detail.segments.length}</span>
                  </div>
                  <span
                    className={`panel-state ${!processing?.speech && meeting.transcription_state === "delayed" ? "amber-text" : ""}`}
                  >
                    <i
                      className={`tiny-dot ${processing?.speech ? (processing.speech.state === "waiting" ? "" : "processing-dot") : meeting.transcription_state === "processing" || meeting.transcription_state === "delayed" ? "processing-dot" : ""}`}
                    />
                    {processing?.speech
                      ? processing.speech.state === "waiting"
                        ? "인식 대기 중"
                        : `자막 생성 중 · ${speechPercent(processing.speech)}%`
                      : meeting.transcription_state === "delayed"
                      ? `지연 인식 · ${meeting.pending_units}개 구간`
                      : meeting.transcription_state === "processing"
                        ? "자막 생성 중"
                        : speechStopped
                          ? `인식 취소됨 · ${meeting.pending_units}개 구간 남음`
                        : meeting.pending_units
                          ? `${meeting.pending_units}개 구간 대기`
                          : "PC에 저장됨"}
                  </span>
                </div>
                <label className="transcript-search">
                  <Icon name="search" size={15} />
                  <input
                    placeholder="대화 내용 검색"
                    aria-label="대화 내용 검색"
                    value={transcriptSearch}
                    onChange={(event) =>
                      setTranscriptSearch(event.target.value)
                    }
                  />
                  {transcriptSearch && (
                    <button
                      className="text-clear"
                      onClick={() => setTranscriptSearch("")}
                      title="검색 지우기"
                    >
                      <Icon name="close" size={13} />
                    </button>
                  )}
                </label>
                <div
                  className="transcript-scroll"
                  ref={transcripts}
                  onScroll={() => {
                    const element = transcripts.current;
                    if (element)
                      followTranscript.current =
                        element.scrollHeight -
                          element.scrollTop -
                          element.clientHeight <
                        90;
                  }}
                >
                  {!detail.segments.length && !partial[meeting.id] ? (
                    <div className="panel-empty">
                      <span className="panel-empty-icon">
                        <Icon name="mic" size={27} />
                      </span>
                      <h3>
                        {speechStopped
                          ? "음성 인식을 취소했어요"
                          : inferenceSetupNeeded
                          ? "녹음은 보관하고, 자막은 준비 후에"
                          : isThisRecording
                            ? "이야기를 듣고 있어요"
                            : processing?.speech || isThisImporting
                              ? "음성을 글로 옮길게요"
                              : nothingHeard
                                ? "인식된 발언이 없어요"
                                : "대화가 여기에 기록돼요"}
                      </h3>
                      <p>
                        {speechStopped
                          ? "녹음은 보관되어 있어요. ‘이어서 처리’를 누르면 인식을 계속합니다."
                          : inferenceSetupNeeded
                          ? "인식 설정을 마치면 보관된 음성으로 자막을 만듭니다."
                          : isThisRecording
                            ? meeting.stt_mode === "openai" &&
                              !app.settings.whisper_preview
                              ? "미리보기 꺼짐 · 발언 구간이 끝나면 전사됩니다."
                              : "인식된 발언이 순서대로 표시됩니다."
                            : processing?.speech || isThisImporting
                              ? "녹음의 앞부분부터 인식한 발언이 차례로 표시됩니다."
                              : nothingHeard
                                ? "음성 인식은 끝났지만 말소리를 찾지 못했어요. 보관 폴더의 녹음 파일을 들어 보고, 소리가 작거나 없으면 마이크를 확인해 주세요."
                                : "녹음을 시작하면 실시간 자막을 확인할 수 있어요."}
                      </p>
                      <div className="subtle-wave">
                        {[10, 19, 31, 22, 39, 27, 17, 33, 22, 12, 26, 17].map(
                          (height, index) => (
                            <i key={index} style={{ height }} />
                          ),
                        )}
                      </div>
                    </div>
                  ) : visibleSegments.length === 0 && transcriptSearch ? (
                    <div className="panel-empty">
                      <Icon name="search" size={24} />
                      <p>일치하는 발언이 없어요.</p>
                    </div>
                  ) : (
                    visibleSegments.map((segment) => (
                      <article
                        id={`segment-${segment.id}`}
                        className={`transcript-row ${highlight === segment.id ? "highlighted" : ""}`}
                        key={segment.id}
                      >
                        <div className="segment-time">
                          <button
                            onClick={() => playEvidence(segment)}
                            title="이 발언의 녹음 듣기"
                          >
                            <Icon name="play" size={11} />
                            {timeLabel(segment.start_ms)}
                          </button>
                        </div>
                        <div className="segment-content">
                          {editSegment?.segment.id === segment.id ? (
                            <form
                              className="segment-editor"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void act("edit-segment", async () => {
                                  await window.meetive.editSegment(
                                    meeting.id,
                                    segment.id,
                                    editSegment.segment.revision,
                                    editSegment.text,
                                  );
                                  setEditSegment(null);
                                  await refresh();
                                });
                              }}
                            >
                              <textarea
                                autoFocus
                                value={editSegment.text}
                                onChange={(event) =>
                                  setEditSegment({
                                    ...editSegment,
                                    text: event.target.value,
                                  })
                                }
                                rows={3}
                              />
                              <div>
                                <span>원래 인식 결과는 보존됩니다.</span>
                                <button
                                  type="button"
                                  className="button subtle tiny"
                                  onClick={() => setEditSegment(null)}
                                >
                                  취소
                                </button>
                                <button
                                  type="submit"
                                  className="button primary tiny"
                                  disabled={
                                    busy === "edit-segment" ||
                                    !editSegment.text.trim()
                                  }
                                >
                                  저장
                                </button>
                              </div>
                            </form>
                          ) : (
                            <>
                              <p>{segment.text}</p>
                              {(segment.edited || segment.needs_review) && (
                                <div className="segment-annotations">
                                  {segment.edited && (
                                    <span>
                                      <Icon name="edit" size={10} />
                                      수정됨
                                    </span>
                                  )}
                                  {segment.needs_review && (
                                    <span className="amber-text">
                                      경계 확인 필요
                                    </span>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                        {editSegment?.segment.id !== segment.id && (
                          <button
                            className="icon-button segment-edit"
                            title="발언 수정"
                            onClick={() =>
                              setEditSegment({ segment, text: segment.text })
                            }
                          >
                            <Icon name="edit" size={14} />
                          </button>
                        )}
                      </article>
                    ))
                  )}
                  {!transcriptSearch && partial[meeting.id] && (
                    <article className="transcript-row partial-row">
                      <div className="segment-time">
                        <span className="partial-dot" />
                      </div>
                      <div className="segment-content">
                        <p>
                          {partial[meeting.id]}
                          <span className="typing-caret" />
                        </p>
                        <small>인식 중 · 내용이 바뀔 수 있어요</small>
                      </div>
                    </article>
                  )}
                </div>
                <div className="transcript-bottom">
                  <span>
                    <Icon name="lock" size={12} />
                    녹음과 발언은 이 PC에만 저장
                  </span>
                  <button
                    onClick={() => {
                      followTranscript.current = true;
                      if (transcripts.current)
                        transcripts.current.scrollTo({
                          top: transcripts.current.scrollHeight,
                          behavior: "smooth",
                        });
                    }}
                  >
                    최신 발언으로
                    <Icon name="arrow" className="rotate-90" size={12} />
                  </button>
                </div>
                {audioUrl && (
                  <div className="audio-player">
                    <div>
                      <Icon name="headphones" size={14} />
                      <span>{audioLabel}</span>
                      <button
                        className="icon-button"
                        title="재생 닫기"
                        onClick={() => setAudioUrl(null)}
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </div>
                    <audio key={audioUrl} src={audioUrl} autoPlay controls />
                  </div>
                )}
              </section>
              <section className="summary-panel">
                <div className="panel-heading">
                  <div>
                    <Icon name="sparkles" size={18} />
                    <h2>회의 노트</h2>
                    <span
                      className={`badge ${meeting.minutes_state === "approved" ? "green" : "blue"} small-badge`}
                    >
                      {meeting.minutes_state === "approved"
                        ? "검토 완료"
                        : "자동 초안"}
                    </span>
                  </div>
                  <span className="flex-spacer" />
                  <button
                    className={`icon-button ${historyOpen ? "is-active" : ""}`}
                    title={historyOpen ? "현재 회의록 보기" : "변경 이력"}
                    aria-pressed={historyOpen}
                    onClick={() => setHistoryOpen(!historyOpen)}
                  >
                    <Icon name="history" size={16} />
                  </button>
                  <button
                    className="icon-button"
                    title="회의록 복사"
                    disabled={busy === "copy"}
                    onClick={() => copyContent("minutes")}
                  >
                    <Icon name="copy" size={16} />
                  </button>
                  <button
                    className={`icon-button ${meeting.summary_state === "processing" ? "is-spinning" : ""}`}
                    title="회의 내용 다시 정리"
                    disabled={
                      busy === "summary" ||
                      meeting.summary_state === "processing" ||
                      !detail.segments.length
                    }
                    onClick={() =>
                      void act("summary", async () => {
                        await window.meetive.requestSummary(meeting.id, false);
                        await refresh();
                      })
                    }
                  >
                    <Icon name="refresh" size={16} />
                  </button>
                </div>
                {historyOpen ? (
                  <MinutesHistoryPanel
                    key={meeting.id}
                    meetingId={meeting.id}
                    revisionKey={`${meeting.summary_revision}:${meeting.minutes_state}`}
                    currentItems={detail.items}
                    segments={detail.segments}
                    onClose={() => setHistoryOpen(false)}
                    onEvidence={focusEvidence}
                    onError={(error) => notify(errorText(error), true)}
                  />
                ) : (
                  <>
                    <div
                      className="summary-tabs"
                      role="tablist"
                      aria-label="회의 노트 분류"
                    >
                      {(
                        [
                          ["all", "전체"],
                          ["decision", "결정사항"],
                          ["action", "할 일"],
                          ["flow", "흐름도"],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          role="tab"
                          aria-selected={summaryFilter === key}
                          key={key}
                          className={summaryFilter === key ? "selected" : ""}
                          onClick={() => setSummaryFilter(key)}
                        >
                          {label}
                          {key !== "all" && key !== "flow" && (
                            <span>
                              {
                                detail.items.filter(
                                  (item) =>
                                    item.kind === key && !item.invalidated,
                                ).length
                              }
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                    <div className="summary-scroll">
                      {summaryFilter === "flow" ? (
                        <FlowDiagram
                          items={detail.items}
                          segments={detail.segments}
                          onEvidence={focusEvidence}
                        />
                      ) : !itemCount ? (
                        <div className="panel-empty summary-empty">
                          <span className="panel-empty-icon">
                            <Icon name="sparkles" size={28} />
                          </span>
                          <h3>
                            {meeting.summary_state === "processing"
                              ? "대화의 핵심을 정리하고 있어요"
                              : "이야기 속 중요한 순간들"}
                          </h3>
                          <p>
                            {meeting.summary_state === "processing"
                              ? "자막을 보면서 조금만 기다려 주세요."
                              : "확정된 발언을 바탕으로 주요 논의와\n결정사항, 할 일을 모아드려요."}
                          </p>
                          <div className="empty-note-samples">
                            <span>
                              <Icon name="check" size={13} />
                              어떤 결정을 내렸나요?
                            </span>
                            <span>
                              <Icon name="checklist" size={13} />
                              다음으로 할 일은 무엇인가요?
                            </span>
                          </div>
                        </div>
                      ) : (
                        kindOrder
                          .filter(
                            (kind) =>
                              summaryFilter === "all" || kind === summaryFilter,
                          )
                          .map((kind) => {
                            const items = detail.items.filter(
                              (item) => item.kind === kind && !item.invalidated,
                            );
                            if (!items.length) return null;
                            return (
                              <div
                                className={`note-group kind-${kind}`}
                                key={kind}
                              >
                                <h3>
                                  <Icon name={kinds[kind].icon} size={16} />
                                  {kinds[kind].label}
                                  <span>{items.length}</span>
                                </h3>
                                {items.map((item) => (
                                  <NoteCard
                                    key={item.id}
                                    item={item}
                                    segments={detail.segments}
                                    onEdit={() => setEditItem(item)}
                                    onEvidence={focusEvidence}
                                  />
                                ))}
                              </div>
                            );
                          })
                      )}
                    </div>
                  </>
                )}
                <div className="summary-bottom">
                  <span>
                    <Icon name="clock" size={12} />
                    {latestSnapshot
                      ? `${clockLabel(latestSnapshot.created_at)}에 정리됨`
                      : "발언이 쌓이면 정리가 시작돼요"}
                  </span>
                  <span>
                    {meeting.summary_state === "processing"
                      ? "정리 중…"
                      : meeting.minutes_cancelled
                        ? "정리 취소됨"
                      : meeting.summary_state === "stale"
                        ? "새 내용 반영 대기"
                        : "근거와 함께 확인하세요"}
                  </span>
                </div>
              </section>
            </div>
            <footer className="meeting-footer">
              <div>
                <Icon name="shield" size={15} />
                <span>
                  {meeting.minutes_state === "approved"
                    ? "검토를 완료한 회의록입니다. 이후 수정은 새 초안으로 남습니다."
                    : "자동으로 정리된 내용은 검토 후 확정해 주세요."}
                </span>
              </div>
              <div>
                {meeting.minutes_state === "review_ready" && (
                  <button
                    className="button secondary small"
                    disabled={Boolean(busy)}
                    onClick={() => {
                      setAcknowledgeGaps(false);
                      setConfirm("approve");
                    }}
                  >
                    <Icon name="check" size={15} />
                    검토 완료로 표시
                  </button>
                )}
                <button
                  className="button primary small"
                  disabled={
                    isThisRecording ||
                    canResume ||
                    meeting.capture_state === "ready" ||
                    busy === "final" ||
                    meeting.summary_state === "processing"
                  }
                  onClick={() => {
                    setAcknowledgeGaps(false);
                    setConfirm("final");
                  }}
                >
                  <Icon name="sparkles" size={15} />
                  최종 회의록 만들기
                </button>
              </div>
            </footer>
          </div>
        )}
      </main>

      {createOpen && (
        <NewMeetingDialog
          settings={app.settings}
          busy={busy === "create"}
          importBlocked={Boolean(app.active_stream_id) || anyImport}
          onClose={() => setCreateOpen(false)}
          onCreate={(input, audioFiles) =>
            void act("create", async () => {
              const result = await window.meetive.createMeeting(input);
              setCreateOpen(false);
              await refresh();
              await selectMeeting(result.meeting.id);
              // Same session/progress/cancel path as attaching from the meeting view.
              attachAudioFiles(audioFiles, result.meeting.id);
            })
          }
        />
      )}
      {editItem && detail && (
        <ItemEditor
          item={editItem}
          busy={busy === "edit-item"}
          onClose={() => setEditItem(null)}
          onSave={(patch) =>
            void act("edit-item", async () => {
              await window.meetive.editItem(
                detail.meeting.id,
                editItem.id,
                editItem.revision,
                patch,
              );
              setEditItem(null);
              await refresh();
            })
          }
        />
      )}
      {output && detail && (
        <Dialog
          title={output === "pdf" ? "회의록 PDF 저장" : "회의록 인쇄"}
          description={
            output === "pdf"
              ? "현재 회의록을 A4 PDF 파일로 저장합니다."
              : "현재 회의록을 인쇄합니다. 인쇄 설정 창이 열립니다."
          }
          onClose={() => {
            if (busy !== "output") setOutput(null);
          }}
        >
          <div className="confirm-content">
            {detail.meeting.minutes_state !== "approved" && (
              <div className="inline-note amber">
                <Icon name="alert" />
                <span>
                  검토 완료 전의 자동 초안입니다. 문서에 “자동 초안·미확정”으로
                  표시됩니다.
                </span>
              </div>
            )}
            <label className="acknowledge">
              <input
                type="checkbox"
                checked={includeTranscript}
                onChange={(event) => setIncludeTranscript(event.target.checked)}
              />
              <span>녹취록 전체를 회의록 뒤에 함께 넣습니다.</span>
            </label>
            <label className="acknowledge">
              <input
                type="checkbox"
                checked={includeFlow}
                onChange={(event) => setIncludeFlow(event.target.checked)}
              />
              <span>
                흐름도 포함 · 주제별 제안 → 결정 → 할 일의 흐름을 그림으로
                넣습니다.
              </span>
            </label>
            <footer className="modal-footer">
              <button
                className="button secondary"
                disabled={busy === "output"}
                onClick={() => setOutput(null)}
              >
                취소
              </button>
              <button
                className="button primary"
                disabled={Boolean(busy)}
                onClick={runOutput}
              >
                <Icon name={output === "pdf" ? "download" : "printer"} size={15} />
                {busy === "output"
                  ? "준비 중…"
                  : output === "pdf"
                    ? "PDF로 저장"
                    : "인쇄"}
              </button>
            </footer>
          </div>
        </Dialog>
      )}
      {confirm && detail && (
        <Dialog
          title={
            confirm === "cancel-recording"
              ? "녹음을 취소하고 기록을 모두 삭제할까요?"
              : confirm === "delete"
                ? "이 회의를 삭제할까요?"
                : confirm === "approve"
                  ? "회의록 검토를 완료할까요?"
                  : "최종 회의록 만들기"
          }
          description={
            deleting
              ? `“${detail.meeting.title}”의 녹음 파일, 대화 기록, 요약과 회의록을 모두 휴지통으로 이동합니다.`
              : confirm === "approve"
                ? "현재 회의록 버전에 검토 완료 기록을 남깁니다."
                : "확정된 전체 발언을 검토해 회의록을 정리합니다."
          }
          onClose={() => {
            if (!confirmingRef.current) setConfirm(null);
          }}
        >
          <div className="confirm-content">
            {deleting ? (
              <div className="inline-note amber">
                <Icon name="alert" />
                <span>
                  {isThisRecording
                    ? "확인하면 진행 중인 녹음을 멈추고 이 회의 전체를 삭제합니다. "
                    : "이 회의의 기록을 모두 삭제합니다. "}
                  다른 회의는 유지되며, 서버에는 백업이 없습니다.
                </span>
              </div>
            ) : (
              <>
                <p>
                  {confirm === "final"
                    ? detail.segments.length
                      ? "인식을 마친 내용과 직접 수정한 내용을 기준으로 정리합니다. 서버 연결이 필요하며 결과는 이 PC에 저장됩니다."
                      : "현재 인식된 발언이 없습니다. 발언 없음으로 회의를 마무리하고 결과를 이 PC에 저장합니다."
                    : "결정사항, 담당자, 기한과 발언 근거를 확인하셨나요? 이후 내용이 바뀌어도 이 승인본은 보존됩니다."}
                </p>
                {hasGaps && (
                  <label className="acknowledge">
                    <input
                      type="checkbox"
                      checked={acknowledgeGaps}
                      onChange={(event) =>
                        setAcknowledgeGaps(event.target.checked)
                      }
                    />
                    <span>
                      미수집 또는 미인식 구간이 있음을 확인했습니다. 누락 안내를
                      포함한 부분 회의록으로 진행합니다.
                    </span>
                  </label>
                )}
              </>
            )}
            <footer className="modal-footer">
              <button
                className="button secondary"
                disabled={Boolean(busy)}
                onClick={() => setConfirm(null)}
              >
                {deleting ? "돌아가기" : "취소"}
              </button>
              <button
                className={`button ${deleting ? "danger" : "primary"}`}
                disabled={
                  Boolean(busy) || (!deleting && hasGaps && !acknowledgeGaps)
                }
                onClick={performConfirm}
              >
                {busy
                  ? "처리 중…"
                  : confirm === "cancel-recording"
                    ? "취소하고 모두 삭제"
                    : confirm === "delete"
                      ? "회의 삭제"
                      : confirm === "approve"
                        ? "검토 완료"
                        : "최종 정리 시작"}
              </button>
            </footer>
          </div>
        </Dialog>
      )}
      {toast && (
        <div
          className={`toast ${toast.error ? "error" : ""}`}
          role={toast.error ? "alert" : "status"}
        >
          <Icon name={toast.error ? "alert" : "check"} size={18} />
          <span>{toast.message}</span>
          <button
            className="icon-button"
            onClick={() => setToast(null)}
            title="알림 닫기"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function ItemEditor({
  item,
  busy,
  onClose,
  onSave,
}: {
  item: SummaryItem;
  busy: boolean;
  onClose: () => void;
  onSave: (
    patch: Partial<
      Pick<
        SummaryItem,
        | "title"
        | "detail"
        | "state"
        | "assignee_text"
        | "due_text"
        | "invalidated"
      >
    >,
  ) => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [detail, setDetail] = useState(item.detail);
  const [assignee, setAssignee] = useState(item.assignee_text || "");
  const [due, setDue] = useState(item.due_text || "");
  return (
    <Dialog
      title={`${kinds[item.kind].label} 수정`}
      description="직접 수정한 항목은 자동 정리가 덮어쓰지 않습니다."
      onClose={onClose}
    >
      <form
        className="modal-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSave({
            title,
            detail,
            assignee_text: assignee.trim() || null,
            due_text: due.trim() || null,
          });
        }}
      >
        <label className="field-label">
          제목
          <input
            data-autofocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
        </label>
        <label className="field-label">
          내용
          <textarea
            rows={4}
            value={detail}
            onChange={(event) => setDetail(event.target.value)}
          />
        </label>
        {item.kind === "action" && (
          <div className="two-fields">
            <label className="field-label">
              담당자
              <input
                value={assignee}
                onChange={(event) => setAssignee(event.target.value)}
                placeholder="미정"
              />
            </label>
            <label className="field-label">
              기한
              <input
                value={due}
                onChange={(event) => setDue(event.target.value)}
                placeholder="미정"
              />
            </label>
          </div>
        )}
        <footer className="modal-footer">
          <button
            type="button"
            className="button subtle danger-text"
            disabled={busy}
            onClick={() => onSave({ invalidated: true })}
          >
            <Icon name="trash" size={14} />
            항목 제외
          </button>
          <span className="flex-spacer" />
          <button type="button" className="button secondary" onClick={onClose}>
            취소
          </button>
          <button className="button primary" disabled={busy || !title.trim()}>
            저장
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

function SettingsPage({
  settings,
  active,
  busy,
  act,
  refresh,
  notify,
}: {
  settings: ClientSettings;
  active: boolean;
  busy: string | null;
  act: (key: string, action: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
  notify: (message: string, error?: boolean) => void;
}) {
  const [url, setUrl] = useState(settings.server_url);
  const [key, setKey] = useState("");
  const [mode, setMode] = useState(settings.last_stt_mode);
  const [connection, setConnection] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) {
      setUrl(settings.server_url);
      setMode(settings.last_stt_mode);
    }
  }, [settings.server_url, settings.last_stt_mode, dirty]);
  return (
    <div className="settings-page">
      <header className="page-heading">
        <div>
          <div className="eyebrow">MAKE IT YOURS</div>
          <h1>내 작업 환경</h1>
          <p>기록 보관, 음성 인식과 요약 연결을 설정하세요.</p>
        </div>
        <span className="settings-symbol">
          <Icon name="settings" size={31} />
        </span>
      </header>
      <div className="settings-layout">
        <div className="settings-cards">
          <SummarySettings
            seconds={settings.summary_interval_seconds}
            busy={busy}
            act={act}
            refresh={refresh}
            notify={notify}
          />
          <SummaryConnectionSettings
            settings={settings}
            busy={busy}
            act={act}
            refresh={refresh}
            notify={notify}
          />
          <section className="settings-card">
            <div className="settings-card-heading">
              <span className="settings-section-icon">
                <Icon name="folder" size={20} />
              </span>
              <div>
                <h2>기록 보관함</h2>
                <p>녹음, 녹취록, 회의록의 원본이 저장되는 곳</p>
              </div>
              <span className="badge green">로컬 전용</span>
            </div>
            <div className="directory-display">
              <Icon name="folder" size={17} />
              <span title={settings.storage_directory}>
                {settings.storage_directory ||
                  "데스크톱 앱에서 보관 폴더를 선택해 주세요."}
              </span>
              <button
                className="button secondary tiny"
                disabled={active || busy === "directory"}
                onClick={() =>
                  void act("directory", async () => {
                    const chosen = await window.meetive.chooseDirectory();
                    if (chosen) {
                      await refresh();
                      notify("보관 폴더를 변경했습니다.");
                    }
                  })
                }
              >
                폴더 선택
              </button>
            </div>
            <div className="setting-details">
              <span>
                <Icon name="check" size={13} />
                자동 삭제하지 않음
              </span>
              <span>
                <Icon name="check" size={13} />
                서버에 백업하지 않음
              </span>
            </div>
            {active && (
              <p className="field-hint">
                보관 폴더는 녹음이 끝난 뒤 변경할 수 있습니다.
              </p>
            )}
          </section>
          <section className="settings-card">
            <div className="settings-card-heading">
              <span className="settings-section-icon">
                <Icon name="server" size={20} />
              </span>
              <div>
                <h2>Meetive 서버</h2>
                <p>서버 음성 인식과 Meetive 방식의 요약에 사용합니다.</p>
              </div>
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void act("save-settings", async () => {
                  await window.meetive.saveSettings({
                    server_url: url.trim(),
                    ...(key ? { api_key: key } : {}),
                    last_stt_mode: mode,
                  });
                  setKey("");
                  setDirty(false);
                  setConnection(null);
                  await refresh();
                  notify("설정을 저장했습니다.");
                });
              }}
            >
              <label className="field-label">
                서버 주소
                <input
                  type="url"
                  value={url}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setDirty(true);
                    setConnection(null);
                  }}
                  placeholder="https://meetive.example.com"
                />
              </label>
              <label className="field-label">
                API 키
                {settings.has_api_key && (
                  <span className="field-hint registered">
                    <Icon name="check" size={11} />
                    등록됨
                  </span>
                )}
                <input
                  type="password"
                  autoComplete="new-password"
                  value={key}
                  onChange={(event) => {
                    setKey(event.target.value);
                    setDirty(true);
                  }}
                  placeholder={
                    settings.has_api_key
                      ? "변경하려면 새 키를 입력해 주세요."
                      : "서버에서 발급한 API 키"
                  }
                />
              </label>
              <div className="settings-form-actions">
                {connection && (
                  <span
                    className={`connection-result ${connection.ok ? "success" : "failed"}`}
                  >
                    <Icon name={connection.ok ? "check" : "alert"} size={14} />
                    {connection.message}
                  </span>
                )}
                <span className="flex-spacer" />
                <button
                  type="button"
                  className="button secondary small"
                  disabled={
                    dirty || !settings.server_url || busy === "test-connection"
                  }
                  title={
                    dirty
                      ? "설정을 저장한 뒤 연결을 확인해 주세요."
                      : "저장한 서버 연결 확인"
                  }
                  onClick={() =>
                    void act("test-connection", async () => {
                      setConnection(await window.meetive.testConnection());
                    })
                  }
                >
                  {busy === "test-connection" ? "확인 중…" : "연결 확인"}
                </button>
                <button
                  className="button primary small"
                  disabled={busy === "save-settings"}
                >
                  설정 저장
                </button>
              </div>
            </form>
            <div className="privacy-note">
              <Icon name="shield" size={15} />
              <p>
                Meetive 서버는 요청한 음성이나 텍스트를 처리 중에만 사용하며
                결과를 보관하지 않습니다. 직접 연결한 vLLM 서버에는 해당 서버의
                보관 정책이 적용됩니다.
              </p>
            </div>
          </section>
          <WhisperSettings
            settings={settings}
            busy={busy}
            act={act}
            refresh={refresh}
            notify={notify}
          />
          <section className="settings-card">
            <div className="settings-card-heading">
              <span className="settings-section-icon">
                <Icon name="monitor" size={20} />
              </span>
              <div>
                <h2>로컬 음성 인식</h2>
                <p>이 PC의 CPU 또는 GPU로, 인터넷 없이도 자막을 만듭니다.</p>
              </div>
              <span
                className={`badge ${settings.model_status.ready ? "green" : "amber"}`}
              >
                {settings.model_status.ready
                  ? "사용 가능"
                  : settings.model_status.installed
                    ? "준비 확인 필요"
                    : "모델 준비 필요"}
              </span>
            </div>
            <ComputeSettings
              settings={settings}
              active={active}
              busy={busy}
              act={act}
              refresh={refresh}
              notify={notify}
            />
            <ModelSettings
              settings={settings}
              active={active}
              busy={busy}
              act={act}
              refresh={refresh}
              notify={notify}
            />
            <div className="default-mode-setting">
              <span className="field-label">새 회의의 기본 인식 위치</span>
              <select
                value={mode}
                onChange={(event) => {
                  const next = event.target.value as SttMode;
                  setMode(next);
                  void act("mode", async () => {
                    await window.meetive.saveSettings({
                      server_url: settings.server_url,
                      last_stt_mode: next,
                    });
                    await refresh();
                  });
                }}
              >
                {(Object.keys(sttModes) as SttMode[]).map((value) => (
                  <option key={value} value={value}>
                    {sttModes[value].option}
                  </option>
                ))}
              </select>
            </div>
          </section>
        </div>
        <aside className="settings-aside">
          <div className="privacy-feature">
            <span>
              <Icon name="shield" size={30} />
            </span>
            <h3>
              보관은 로컬에,
              <br />
              선택은 나에게.
            </h3>
            <p>내 회의의 원본은 항상 이 PC에 있습니다.</p>
            <ul>
              <li>
                <Icon name="check" size={14} />
                모든 결과를 PC에 보관
              </li>
              <li>
                <Icon name="check" size={14} />
                음성 인식 위치 직접 선택
              </li>
              <li>
                <Icon name="check" size={14} />
                사용자 동의 없는 자동 전환 없음
              </li>
              <li>
                <Icon name="check" size={14} />
                회의별 백업 파일 내보내기
              </li>
            </ul>
          </div>
          <div className="settings-tip">
            <Icon name="book" size={18} />
            <h4>다른 PC로 옮기려면</h4>
            <p>
              회의 상세의 <strong>내보내기 → 전체 회의 백업</strong>을
              이용하세요. 새 PC에서 파일을 가져오면 기록을 이어서 볼 수
              있습니다.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
