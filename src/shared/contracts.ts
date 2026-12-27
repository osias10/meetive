/** "openai": a generic OpenAI-compatible Whisper server (`/v1/audio/transcriptions`). */
export type SttMode = "server" | "local" | "openai";
export const STT_MODES: readonly SttMode[] = ["server", "local", "openai"];
export type SummaryProvider = "meetive" | "vllm";
export type ItemKind =
  "topic" | "proposal" | "decision" | "action" | "question" | "hold";
export interface ModelInfo {
  engine: string;
  model: string;
  revision: string;
}
export interface SttRequest {
  type: "start";
  job_id: string;
  attempt_generation: number;
  stream_id: string;
  purpose: "preview" | "final";
  sample_rate: 16000;
  input_start_sample: number;
  owned_start_sample: number;
  owned_end_sample: number;
  sample_count: number;
  language: "ko";
  glossary: string[];
}
export interface SttSegment {
  start_sample: number;
  end_sample: number;
  text: string;
  timing_precision_ms: number;
  needs_review?: boolean;
}
export interface SttResult {
  type: "result";
  job_id: string;
  attempt_generation: number;
  segments: SttSegment[];
  /** Original model utterances before ownership trimming; timestamps stay within the input range. */
  raw_segments?: SttSegment[];
  model_info: ModelInfo;
}
export interface Evidence {
  segment_id: string;
  revision: number;
}
export interface SummaryChange {
  op: "add" | "update" | "invalidate";
  client_key?: string;
  item_id?: string | null;
  kind: ItemKind;
  state: string;
  title: string;
  detail: string;
  assignee_text: string | null;
  due_text: string | null;
  due_at: string | null;
  evidence: Evidence[];
  supersedes_item_id?: string | null;
  /**
   * Topic this item belongs to. In a SummaryChange it may name an input item id
   * or the client_key of an add in the same response; stored items hold ids only.
   * Absent/null on an update keeps the stored link.
   */
  topic_item_id?: string | null;
  /** Items this one came from (≤ 3), same reference rules as topic_item_id. */
  derived_from_item_ids?: string[] | null;
}
export interface SummaryItem extends Omit<
  SummaryChange,
  "op" | "client_key" | "item_id"
> {
  id: string;
  revision: number;
  manual_locked: boolean;
  needs_review: boolean;
  invalidated: boolean;
}
export interface SummaryRequest {
  request_id: string;
  mode: "live" | "final";
  segments: {
    id: string;
    revision: number;
    text: string;
    start_sample: number;
    end_sample: number;
  }[];
  /** Historical text for checking an existing item's old evidence; never valid evidence for new output. */
  prior_segments?: {
    id: string;
    revision: number;
    text: string;
    start_sample: number;
    end_sample: number;
  }[];
  items: SummaryItem[];
  meeting_date: string;
  timezone: string;
  glossary: string[];
}
export interface SummaryResult {
  changes: SummaryChange[];
  model_info: ModelInfo;
}
export interface Meeting {
  id: string;
  title: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  stt_mode: SttMode;
  auto_summary: boolean;
  glossary: string[];
  capture_state: "ready" | "recording" | "paused" | "interrupted" | "stopped";
  transcription_state:
    "ready" | "processing" | "waiting" | "delayed" | "error" | "complete";
  summary_state: "waiting" | "processing" | "current" | "stale" | "error";
  /** An explicit manual or final summary request is still pending. */
  summary_requested: boolean;
  minutes_state: "draft" | "review_ready" | "approved";
  transcript_revision: number;
  summary_revision: number;
  total_samples: number;
  pending_units: number;
  /** The user stopped the recognition of stored speech, and has not continued it yet. */
  speech_cancelled: boolean;
  /** The same for minutes that would otherwise be written. */
  minutes_cancelled: boolean;
  error: string | null;
}
export interface TranscriptSegment extends SttSegment {
  id: string;
  stream_id: string;
  text_raw: string;
  revision: number;
  start_ms: number;
  end_ms: number;
  edited: boolean;
}
export interface MinutesSnapshot {
  id: string;
  revision: number;
  transcript_revision: number;
  kind: "live" | "final";
  created_at: string;
  approved_at: string | null;
  partial: boolean;
  items: SummaryItem[];
}
/** How a minutes version came to be; "approved" is a final snapshot the user marked reviewed. */
export type MinutesVersionKind = "live" | "final" | "approved" | "manual";
export interface MinutesHistoryEntry {
  /** Snapshot id or manual-edit version id. */
  id: string;
  source: "snapshot" | "edit";
  kind: MinutesVersionKind;
  /** summary_revision this version represents. */
  revision: number;
  created_at: string;
  approved_at: string | null;
  partial: boolean;
  /** Visible (non-invalidated) item count, total and per kind. */
  item_count: number;
  counts: Partial<Record<ItemKind, number>>;
  /** True when this version is the meeting's current summary_revision. */
  current: boolean;
}
export interface MinutesVersion {
  entry: MinutesHistoryEntry;
  items: SummaryItem[];
}
export type CopyKind = "minutes" | "transcript";
export interface MeetingDetail {
  meeting: Meeting;
  segments: TranscriptSegment[];
  items: SummaryItem[];
  snapshots: MinutesSnapshot[];
  gaps: { reason: string; start_ms: number; end_ms: number | null }[];
  pauses: { start_ms: number; end_ms: number | null }[];
}
export interface LocalModelProfileStatus {
  id: string;
  name: string;
  tier: "light" | "balanced" | "quality";
  description: string;
  hardware_hint: string;
  filename: string;
  bytes: number;
  sha256: string;
  revision: string;
  installed: boolean;
  ready: boolean;
  selected: boolean;
  progress: number | null;
  error: string | null;
}
export interface ModelStatus {
  installed: boolean;
  ready: boolean;
  model: string;
  progress: number | null;
  error: string | null;
  selected_model_id: string;
  engine_ready: boolean;
  installing_model: string | null;
  profiles: LocalModelProfileStatus[];
}
export interface LocalGpuDevice {
  /** Persistent identity from the Vulkan physical-device UUID, not an adapter list position. */
  id: string;
  index: number;
  name: string;
  vendor: string;
  total_memory_bytes: number;
  free_memory_bytes: number;
}
export interface LocalDiagnostic {
  model_id: string;
  backend: "cpu" | "vulkan";
  device_name: string;
  audio_seconds: number;
  elapsed_seconds: number;
  real_time_factor: number;
  transcript: string;
  passed: boolean;
  message: string;
  timestamp: string;
}
export interface LocalComputeStatus {
  devices: LocalGpuDevice[];
  /** Resolved device display name; CPU is explicit when GPU is unavailable or failed. */
  active_device: string;
  backend: "cpu" | "vulkan";
  ready: boolean;
  reason: string | null;
  probing: boolean;
  diagnosing: boolean;
  last_diagnostic: LocalDiagnostic | null;
}
export interface ClientSettings {
  server_url: string;
  has_api_key: boolean;
  storage_directory: string;
  last_stt_mode: SttMode;
  summary_interval_seconds: number;
  summary_provider: SummaryProvider;
  vllm_url: string;
  vllm_model: string;
  has_vllm_api_key: boolean;
  /** OpenAI-compatible Whisper base URL (without /v1); empty when not configured. */
  whisper_url: string;
  whisper_model: string;
  has_whisper_api_key: boolean;
  /** Live preview requests for openai-mode meetings; off by default (cost/load). */
  whisper_preview: boolean;
  model_status: ModelStatus;
  local_compute: string;
  local_compute_status: LocalComputeStatus;
  hardware: {
    logical_cores: number;
    memory_gib: number;
    recommended_model_id: string;
  };
}
/** Work in progress on a meeting that is not being recorded right now. */
export interface MeetingProcessing {
  /** Recognition of stored audio; null once no audio is left to recognize. */
  speech: {
    /** Audio dealt with so far, including parts given up after repeated failures. */
    done_samples: number;
    total_samples: number;
    state: "running" | "retrying" | "waiting";
    /** Epoch milliseconds; null while this app session has not begun yet. */
    started_at: number | null;
    /** Estimate from the speed so far; null until enough audio was recognized. */
    remaining_ms: number | null;
  } | null;
  /** Minutes that follow the recognition above or an explicit request. */
  minutes: {
    /** Share of the transcript already covered, 0 to 1. */
    fraction: number;
    state: "running" | "retrying" | "waiting";
    started_at: number;
  } | null;
}
export interface AppState {
  meetings: Meeting[];
  /** By meeting id; meetings without unfinished work are absent. */
  processing: Record<string, MeetingProcessing>;
  settings: ClientSettings;
  active_stream_id: string | null;
  active_meeting_id: string | null;
  /** Meeting that is currently receiving an attached (pre-recorded) audio file. */
  importing_meeting_id: string | null;
  version: string;
}
/** Largest PCM block per importPcm call: 30 s of 16 kHz mono PCM16. */
export const IMPORT_BLOCK_MAX_BYTES = 16000 * 2 * 30;
/** Upper bound for one attached audio file after decoding (10 hours). */
export const IMPORT_MAX_SAMPLES = 16000 * 3600 * 10;
export interface CreateMeetingInput {
  title: string;
  stt_mode: SttMode;
  auto_summary: boolean;
  glossary: string[];
}
export interface AppEvent {
  type: "changed" | "partial" | "status" | "stop-requested";
  meeting_id?: string;
  text?: string;
  message?: string;
}
export type ExportKind = "audio" | "transcript" | "minutes" | "bundle";
export interface MeetingDesktopBridge {
  getState(): Promise<AppState>;
  getMeeting(meeting_id: string): Promise<MeetingDetail>;
  /** Tells which meeting is open, so its stored speech is served first; null for none. */
  viewMeeting(meeting_id: string | null): Promise<void>;
  createMeeting(input: CreateMeetingInput): Promise<MeetingDetail>;
  startCapture(meeting_id: string): Promise<{ stream_id: string }>;
  appendPcm(
    stream_id: string,
    pcm: ArrayBuffer,
  ): Promise<{ total_samples: number }>;
  stopCapture(stream_id: string, reason?: string): Promise<void>;
  pauseCapture(stream_id: string): Promise<void>;
  finishCapture(meeting_id: string): Promise<void>;
  /** Opens an attached-file stream; the meeting is unchanged until finishImport. */
  startImport(meeting_id: string): Promise<{ stream_id: string }>;
  /** 16 kHz mono PCM16 block, at most IMPORT_BLOCK_MAX_BYTES. */
  importPcm(
    stream_id: string,
    pcm: ArrayBuffer,
  ): Promise<{ total_samples: number }>;
  finishImport(stream_id: string): Promise<void>;
  /** Discards everything written for an unfinished import. */
  cancelImport(stream_id: string): Promise<void>;
  editSegment(
    meeting_id: string,
    segment_id: string,
    expected_revision: number,
    text: string,
  ): Promise<void>;
  editItem(
    meeting_id: string,
    item_id: string,
    expected_revision: number,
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
  ): Promise<void>;
  requestSummary(
    meeting_id: string,
    final: boolean,
    acknowledge_gaps?: boolean,
  ): Promise<void>;
  approveMeeting(
    meeting_id: string,
    expected_summary_revision: number,
    acknowledge_gaps?: boolean,
  ): Promise<void>;
  /**
   * Stops recognition and minutes of stored audio, keeping the recording and the text so
   * far. False when the work was already over.
   */
  cancelProcessing(meeting_id: string): Promise<boolean>;
  /** Tries failed work again and continues cancelled work. */
  retryMeeting(meeting_id: string): Promise<void>;
  getAudioClip(meeting_id: string, segment_id: string): Promise<Uint8Array>;
  saveSettings(input: {
    server_url?: string;
    api_key?: string;
    last_stt_mode?: SttMode;
    summary_interval_seconds?: number;
    summary_provider?: SummaryProvider;
    vllm_url?: string;
    vllm_model?: string;
    /** Omit to keep the stored key; empty string explicitly deletes it. */
    vllm_api_key?: string;
    whisper_url?: string;
    whisper_model?: string;
    /** Omit to keep the stored key; empty string explicitly deletes it. */
    whisper_api_key?: string;
    whisper_preview?: boolean;
  }): Promise<ClientSettings>;
  chooseDirectory(): Promise<string | null>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
  listSummaryModels(): Promise<string[]>;
  testSummaryConnection(): Promise<{ ok: boolean; message: string }>;
  /** Sends one second of synthetic silence to the saved Whisper server. */
  testWhisperConnection(): Promise<{ ok: boolean; message: string }>;
  downloadModel(model_id?: string): Promise<void>;
  importModel(model_id?: string): Promise<boolean>;
  selectModel(model_id: string): Promise<ClientSettings>;
  setLocalCompute(preference: string): Promise<ClientSettings>;
  refreshLocalDevices(): Promise<ClientSettings>;
  diagnoseLocalModel(): Promise<LocalDiagnostic>;
  exportMeeting(meeting_id: string, kind: ExportKind): Promise<string | null>;
  importMeeting(): Promise<string | null>;
  /** Writes Markdown (text/plain) and rendered HTML to the system clipboard. */
  copyMeeting(meeting_id: string, kind: CopyKind): Promise<void>;
  /** Renders the minutes to an A4 PDF and asks where to save it; null when cancelled. */
  exportMinutesPdf(
    meeting_id: string,
    include_transcript: boolean,
    /** Adds the static flow diagram (흐름도); off by default. */
    include_flow?: boolean,
  ): Promise<string | null>;
  /** Opens the system print dialog for the minutes; false when cancelled. */
  printMinutes(
    meeting_id: string,
    include_transcript: boolean,
    include_flow?: boolean,
  ): Promise<boolean>;
  /** Newest first; bounded (see MINUTES_HISTORY_LIMIT). */
  getMinutesHistory(meeting_id: string): Promise<MinutesHistoryEntry[]>;
  getMinutesVersion(meeting_id: string, version_id: string): Promise<MinutesVersion>;
  openMeetingFolder(meeting_id: string): Promise<void>;
  deleteMeeting(meeting_id: string): Promise<void>;
  onEvent(callback: (event: AppEvent) => void): () => void;
}
declare global {
  interface Window {
    meetive: MeetingDesktopBridge;
  }
}
