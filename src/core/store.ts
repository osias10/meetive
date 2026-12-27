import { DatabaseSync, backup } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  fsyncSync,
  ftruncateSync,
  renameSync,
  readdirSync,
  statSync,
  unlinkSync,
  statfsSync,
} from "node:fs";
import { join, resolve, relative, basename } from "node:path";
import { validateSttResult } from "../inference/validation.ts";
import {
  CHUNK_SAMPLES,
  FRAME_SAMPLES,
  SAMPLE_RATE,
  UnitPlanner,
  readPcm,
  sealWav,
  wavHeader,
  writeAll,
} from "./audio.ts";
import type {
  CreateMeetingInput,
  Meeting,
  MeetingDetail,
  MeetingProcessing,
  TranscriptSegment,
  SummaryItem,
  SummaryRequest,
  SummaryResult,
  MinutesSnapshot,
  SttResult,
  SttRequest,
  MinutesHistoryEntry,
  MinutesVersion,
} from "../shared/contracts.ts";
import {
  MINUTES_EDIT_LIMIT,
  MINUTES_HISTORY_LIMIT,
  buildMinutesHistory,
  editEntry,
  parseVersionItems,
  snapshotEntry,
} from "../shared/minutes-history.ts";
import {
  EXPORT_KIND_ORDER,
  ITEM_KIND_LABELS,
  itemStateLabel,
} from "../shared/minutes-labels.ts";
import {
  IMPORT_BLOCK_MAX_BYTES,
  IMPORT_MAX_SAMPLES,
} from "../shared/contracts.ts";
import {
  MAX_DERIVED_LINKS,
  canDeriveFrom,
  derivedIds,
  reaches,
} from "../shared/item-links.ts";

type Row = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);
const parse = <T>(value: any): T => JSON.parse(value);
const now = () => new Date().toISOString();
const id = () => randomUUID();
const sha = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const meetingDate = (value: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
const states: Record<string, string[]> = {
  topic: ["active", "resolved"],
  proposal: ["proposed", "accepted", "rejected", "withdrawn"],
  decision: ["decided", "superseded", "cancelled"],
  action: ["proposed", "assigned", "completed", "cancelled"],
  question: ["open", "resolved"],
  hold: ["on_hold", "resumed", "cancelled"],
};

function preserveUnverifiedTail(file: string, samples: number) {
  const boundary = 44 + samples * 2;
  if (statSync(file).size <= boundary) return;
  // Finish and fsync the sidecar before shortening the original, including on orderly error stops.
  // If the disk is still full, leave the original unchanged and let recovery retry later.
  const tail = readFileSync(file).subarray(boundary);
  const fd = openSync(`${file}.unverified`, "w");
  try {
    writeAll(fd, tail, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Nothing but speech whose audio file is missing, truncated or locked was waiting. */
export class UnreadableAudioError extends Error {}
const UNREADABLE = "녹음 파일을 읽지 못해";
/** Most utterances one summary request covers; the work table starts with it. */
const SUMMARY_BATCH = 60;
/**
 * `available_at` of work the user cancelled: never due by itself, only when the user
 * continues. Older versions of the app read it the same way, so no new state is needed.
 */
const HELD = Number.MAX_SAFE_INTEGER;
/** Full batches between two attempts at a size that keeps failing. */
const MAX_BATCH_PATIENCE = 16;
/**
 * How the batch grows after it had to shrink. `from` is the size that fit before a
 * growth that has not proved itself, `full` the full batches since the last change.
 */
const newBatchGrowth = () => ({ from: null as number | null, full: 0, patience: 1 });
const CLAIMABLE =
  "FROM units u JOIN streams s ON s.id=u.stream_id WHERE u.state IN ('pending','retry') AND u.available_at<=? AND s.state!='importing' AND (s.state!='open' OR s.total_samples>=u.end_sample+16000)";
const clock = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}:${two(minutes)}` : minutes}:${two(seconds % 60)}`;
};

export class MeetingStore {
  readonly db: DatabaseSync;
  readonly directory: string;
  private writers = new Map<
    string,
    { fd: number; chunkId: string; path: string; start: number; count: number }
  >();
  private planners = new Map<string, UnitPlanner>();
  private batchGrowth = newBatchGrowth();
  constructor(directory: string, create?: CreateMeetingInput) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true });
    mkdirSync(join(this.directory, "audio"), { recursive: true });
    this.db = new DatabaseSync(join(this.directory, "meeting.sqlite"));
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS streams(id TEXT PRIMARY KEY,start_ms INTEGER NOT NULL,total_samples INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,stream_id TEXT NOT NULL REFERENCES streams(id),path TEXT NOT NULL,start_sample INTEGER NOT NULL,samples INTEGER NOT NULL DEFAULT 0,sealed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS frames(stream_id TEXT NOT NULL,seq INTEGER NOT NULL,chunk_id TEXT NOT NULL REFERENCES chunks(id),start_sample INTEGER NOT NULL,samples INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(stream_id,seq));
      CREATE TABLE IF NOT EXISTS units(id TEXT PRIMARY KEY,stream_id TEXT NOT NULL REFERENCES streams(id),start_sample INTEGER NOT NULL,end_sample INTEGER NOT NULL,forced INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL DEFAULT 'pending',generation INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL DEFAULT 0,error TEXT,result_json TEXT,UNIQUE(stream_id,start_sample,end_sample));
      CREATE TABLE IF NOT EXISTS segments(id TEXT PRIMARY KEY,stream_id TEXT NOT NULL,unit_id TEXT NOT NULL REFERENCES units(id),start_sample INTEGER NOT NULL,end_sample INTEGER NOT NULL,text_raw TEXT NOT NULL,text TEXT NOT NULL,revision INTEGER NOT NULL,edited INTEGER NOT NULL DEFAULT 0,timing_precision_ms INTEGER NOT NULL,needs_review INTEGER NOT NULL DEFAULT 0,model_info TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS segment_revisions(segment_id TEXT NOT NULL,revision INTEGER NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(segment_id,revision));
      CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,segment_id TEXT NOT NULL,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS item_revisions(id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY,revision INTEGER NOT NULL UNIQUE,transcript_revision INTEGER NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,approved_at TEXT,partial INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work(id INTEGER PRIMARY KEY CHECK(id=1),desired_seq INTEGER NOT NULL DEFAULT 0,processed_seq INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL DEFAULT 'idle',available_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,batch_limit INTEGER NOT NULL DEFAULT 60,final_requested INTEGER NOT NULL DEFAULT 0,partial_allowed INTEGER NOT NULL DEFAULT 0,final_revision INTEGER,final_cursor INTEGER NOT NULL DEFAULT 0,final_max INTEGER NOT NULL DEFAULT 0,error TEXT,manual_requested INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS gaps(id TEXT PRIMARY KEY,start_ms INTEGER NOT NULL,end_ms INTEGER,reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pauses(id TEXT PRIMARY KEY,start_ms INTEGER NOT NULL,end_ms INTEGER);
      CREATE TABLE IF NOT EXISTS minutes_edits(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,created_at TEXT NOT NULL,payload TEXT NOT NULL);
      INSERT OR IGNORE INTO work(id) VALUES(1);
    `);
    if (
      !this.rows("PRAGMA table_info(work)").some(
        (column) => column.name === "manual_requested",
      )
    )
      this.db.exec(
        "ALTER TABLE work ADD COLUMN manual_requested INTEGER NOT NULL DEFAULT 0",
      );
    if (
      !this.rows("PRAGMA table_info(units)").some(
        (column) => column.name === "result_json",
      )
    )
      this.db.exec("ALTER TABLE units ADD COLUMN result_json TEXT");
    if (create && !this.getMeta("meeting")) {
      const meeting = {
        id: id(),
        title: create.title.trim(),
        created_at: now(),
        started_at: null,
        ended_at: null,
        stt_mode: create.stt_mode,
        auto_summary: create.auto_summary,
        glossary: create.glossary,
        capture_state: "ready",
        transcript_revision: 1,
        summary_revision: 0,
        error: null,
        minutes_state: "draft",
      };
      this.setMeta("meeting", meeting);
      this.setMeta("schema_version", 1);
      this.writeManifest();
    }
    if (!this.getMeta("meeting"))
      throw new Error("올바른 회의 파일이 아닙니다.");
  }
  private one(sql: string, ...args: any[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  private rows(sql: string, ...args: any[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private run(sql: string, ...args: any[]) {
    return this.db.prepare(sql).run(...args);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  getMeta<T = any>(key: string): T | undefined {
    const row = this.one("SELECT value FROM meta WHERE key=?", key);
    return row ? parse<T>(row.value) : undefined;
  }
  setMeta(key: string, value: unknown) {
    this.run(
      "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key,
      json(value),
    );
  }
  private updateMeeting(patch: Record<string, unknown>) {
    this.setMeta("meeting", {
      ...this.getMeta<Record<string, unknown>>("meeting"),
      ...patch,
    });
  }
  private invalidateDraft() {
    this.updateMeeting({ minutes_state: "draft" });
  }
  get meeting(): Meeting {
    const m = this.getMeta<any>("meeting");
    const work = this.work;
    const pending = Number(
      this.one("SELECT count(*) n FROM units WHERE state!='done'")!.n,
    );
    const failed = Number(
      this.one("SELECT count(*) n FROM units WHERE state='failed'")!.n,
    );
    // Kept only on the units, so it neither hides nor is hidden by any other error.
    const lost = this.rows(
      "SELECT u.error FROM units u JOIN streams s ON s.id=u.stream_id WHERE u.state IN ('failed','retry') AND u.error LIKE ? ORDER BY s.start_ms,u.start_sample",
      `${UNREADABLE}%`,
    );
    const running = Number(
      this.one("SELECT count(*) n FROM units WHERE state='running'")!.n,
    );
    const held = Number(
      this.one(
        "SELECT count(*) n FROM units WHERE state!='failed' AND available_at=?",
        HELD,
      )!.n,
    );
    const total = Number(
      this.one("SELECT coalesce(sum(total_samples),0) n FROM streams")!.n,
    );
    const backlog = this.one(
      "SELECT coalesce(sum(u.end_sample-u.start_sample),0) samples,coalesce(max(s.total_samples-u.end_sample),0) lag FROM units u JOIN streams s ON s.id=u.stream_id WHERE u.state IN ('pending','retry','running') AND u.available_at<? AND s.state!='importing' AND (s.state!='open' OR s.total_samples>=u.end_sample+16000)",
      HELD,
    )!;
    const delayed =
      Number(backlog.samples) > 20 * SAMPLE_RATE ||
      Number(backlog.lag) > 20 * SAMPLE_RATE;
    return {
      ...m,
      total_samples: total,
      pending_units: pending,
      summary_requested: Boolean(work.manual_requested || work.final_requested),
      transcription_state: failed
        ? "error"
        : delayed
          ? "delayed"
          : running
            ? "processing"
            : pending > held
              ? "waiting"
              : m.capture_state === "recording"
                ? "processing"
                : held
                  ? "waiting"
                  : m.capture_state === "ready"
                    ? "ready"
                    : "complete",
      speech_cancelled: held > 0,
      minutes_cancelled: work.available_at === HELD && this.minutesDue,
      summary_state:
        work.state === "running"
          ? "processing"
          : work.state === "failed"
            ? "error"
            : work.desired_seq > work.processed_seq
              ? "stale"
              : m.summary_revision
                ? "current"
                : "waiting",
      error:
        [
          lost[0]?.error,
          lost.length > 1 && `읽지 못한 구간은 모두 ${lost.length}개입니다.`,
          m.error ?? work.error,
        ]
          .filter(Boolean)
          .join(" ") || null,
    };
  }
  get work() {
    return this.one("SELECT * FROM work WHERE id=1")!;
  }
  /** Whether minutes are to be written, now or once their turn comes. */
  private get minutesDue(): boolean {
    const w = this.work;
    return (
      !!w.final_requested ||
      (w.desired_seq > w.processed_seq &&
        !!(w.manual_requested || this.getMeta<any>("meeting").auto_summary))
    );
  }
  /** Samples of all planned speech, and those whose recognition is not over yet. */
  get speechBacklog(): { total: number; remaining: number } {
    const row = this.one(
      "SELECT coalesce(sum(u.end_sample-u.start_sample),0) total,coalesce(sum(CASE WHEN u.state IN ('pending','retry','running') THEN u.end_sample-u.start_sample END),0) remaining FROM units u JOIN streams s ON s.id=u.stream_id WHERE s.state!='importing' AND u.available_at<?",
      HELD,
    )!;
    return { total: Number(row.total), remaining: Number(row.remaining) };
  }
  /** Transcript changes the minutes still have to cover; null when none are due. */
  get minutesBacklog(): Pick<
    NonNullable<MeetingProcessing["minutes"]>,
    "fraction" | "state"
  > | null {
    const w = this.work;
    if (w.state === "failed" || w.available_at === HELD || !this.minutesDue)
      return null;
    const [done, total] = w.final_requested
      ? [w.final_cursor, w.final_max]
      : [w.processed_seq, w.desired_seq];
    return {
      fraction: total ? Math.min(1, done / total) : 0,
      state:
        w.state === "running" ? "running" : w.error ? "retrying" : "waiting",
    };
  }
  detail(): MeetingDetail {
    const segments = this.rows(
      "SELECT s.*,t.start_ms origin_ms FROM segments s JOIN streams t ON t.id=s.stream_id ORDER BY t.start_ms,s.start_sample,s.id",
    ).map((r) => ({
      id: r.id,
      stream_id: r.stream_id,
      text: r.text,
      text_raw: r.text_raw,
      revision: r.revision,
      start_sample: r.start_sample,
      end_sample: r.end_sample,
      start_ms: r.origin_ms + r.start_sample / 16,
      end_ms: r.origin_ms + r.end_sample / 16,
      edited: !!r.edited,
      timing_precision_ms: r.timing_precision_ms,
      needs_review: !!r.needs_review,
    }));
    return {
      meeting: this.meeting,
      segments,
      items: this.items(),
      snapshots: this.rows(
        "SELECT * FROM snapshots ORDER BY revision DESC LIMIT 5",
      ).map((r) => this.snapshot(r)),
      gaps: this.rows(
        "SELECT reason,start_ms,end_ms FROM gaps ORDER BY start_ms",
      ) as MeetingDetail["gaps"],
      pauses: this.rows(
        "SELECT start_ms,end_ms FROM pauses ORDER BY start_ms",
      ) as MeetingDetail["pauses"],
    };
  }
  items(): SummaryItem[] {
    return this.rows("SELECT payload FROM items").map((r) =>
      parse<SummaryItem>(r.payload),
    );
  }
  private snapshot(r: Row): MinutesSnapshot {
    return {
      id: r.id,
      revision: r.revision,
      transcript_revision: r.transcript_revision,
      kind: r.kind,
      created_at: r.created_at,
      approved_at: r.approved_at,
      partial: !!r.partial,
      items: parse(r.payload),
    };
  }
  writeManifest() {
    writeFileSync(
      join(this.directory, "manifest.json"),
      json({
        format: "meetive",
        schema_version: 1,
        meeting_id: this.meeting.id,
        audio: this.rows(
          "SELECT path,stream_id,start_sample,samples FROM chunks",
        ),
        pauses: this.rows("SELECT start_ms,end_ms FROM pauses ORDER BY start_ms"),
        updated_at: now(),
      }),
      "utf8",
    );
  }
  private importingStream(): Row | undefined {
    return this.one("SELECT * FROM streams WHERE state='importing' LIMIT 1");
  }
  start(): string {
    if (this.importingStream())
      throw new Error("오디오 파일을 첨부하는 중에는 녹음할 수 없습니다.");
    if (this.writers.size || this.meeting.capture_state === "recording")
      throw new Error("이미 녹음 중인 회의입니다.");
    const sid = id();
    const m = this.meeting;
    const started = m.started_at ?? now();
    const latestEnd = Number(this.one("SELECT coalesce(max(start_ms+total_samples/16.0),0) n FROM streams")!.n);
    const startMs = Math.max(Math.ceil(latestEnd), Date.now() - Date.parse(started));
    this.transaction(() => {
      this.run(
        "INSERT INTO streams(id,start_ms,state,created_at) VALUES(?,?,'open',?)",
        sid,
        startMs,
        now(),
      );
      this.run("UPDATE gaps SET end_ms=? WHERE end_ms IS NULL", startMs);
      this.run("UPDATE pauses SET end_ms=? WHERE end_ms IS NULL", startMs);
      this.updateMeeting({
        started_at: started,
        ended_at: null,
        capture_state: "recording",
        error: null,
        minutes_state: "draft",
      });
      this.followNewAudio();
    });
    this.planners.set(sid, new UnitPlanner());
    return sid;
  }
  /** New audio outdates a final request, and cancelled minutes do not hold back its own. */
  private followNewAudio() {
    this.run(
      "UPDATE work SET manual_requested=0,available_at=0 WHERE available_at=?",
      HELD,
    );
    this.run(
      "UPDATE work SET final_requested=0,final_revision=NULL,final_cursor=0 WHERE id=1",
    );
  }
  private writer(sid: string, start: number) {
    let writer = this.writers.get(sid);
    if (writer && writer.count >= CHUNK_SAMPLES) {
      this.closeChunk(sid);
      writer = undefined;
    }
    if (!writer) {
      const cid = id();
      const rel = `audio/${sid}-${start}.wav.part`;
      const path = join(this.directory, rel);
      const fd = openSync(path, "wx");
      writeAll(fd, wavHeader(0), 0);
      fsyncSync(fd);
      this.run(
        "INSERT INTO chunks(id,stream_id,path,start_sample) VALUES(?,?,?,?)",
        cid,
        sid,
        rel,
        start,
      );
      writer = { fd, chunkId: cid, path, start, count: 0 };
      this.writers.set(sid, writer);
    }
    return writer;
  }
  append(sid: string, pcm: Uint8Array, boundaries?: number[]): { total_samples: number } {
    if (
      !(pcm instanceof Uint8Array) ||
      pcm.length === 0 ||
      pcm.length > 16000 ||
      pcm.length % 2
    )
      throw new Error("잘못된 음성 프레임입니다.");
    const stream = this.one("SELECT * FROM streams WHERE id=?", sid);
    if (!stream || stream.state !== "open")
      throw new Error("활성 녹음이 아닙니다.");
    const disk = statfsSync(this.directory);
    if (Number(disk.bavail) * Number(disk.bsize) < 256 * 1024 * 1024)
      throw new Error(
        "저장공간이 부족합니다. 녹음을 중단하고 공간을 확보하세요.",
      );
    const start = stream.total_samples;
    const writer = this.writer(sid, start);
    const samples = pcm.length / 2;
    if (writer.count + samples > CHUNK_SAMPLES)
      throw new Error("음성 프레임 경계가 맞지 않습니다.");
    writeAll(writer.fd, pcm, 44 + writer.count * 2);
    fsyncSync(writer.fd);
    const planner = this.planners.get(sid) ?? new UnitPlanner(start);
    this.planners.set(sid, planner);
    const cuts = planner.push(pcm, start);
    this.transaction(() => {
      const seq = this.one(
        "SELECT coalesce(max(seq),-1)+1 n FROM frames WHERE stream_id=?",
        sid,
      )!.n;
      this.run(
        "INSERT INTO frames VALUES(?,?,?,?,?,?)",
        sid,
        seq,
        writer.chunkId,
        start,
        samples,
        sha(pcm),
      );
      this.run(
        "UPDATE chunks SET samples=samples+? WHERE id=?",
        samples,
        writer.chunkId,
      );
      this.run(
        "UPDATE streams SET total_samples=total_samples+? WHERE id=?",
        samples,
        sid,
      );
      for (const c of cuts) this.addUnit(sid, c.start, c.end, c.forced);
    });
    writer.count += samples;
    if (boundaries) for (const cut of cuts) boundaries.push(cut.end);
    return { total_samples: start + samples };
  }
  private addUnit(sid: string, start: number, end: number, forced = false) {
    if (end <= start) return;
    this.run(
      "INSERT OR IGNORE INTO units(id,stream_id,start_sample,end_sample,forced) VALUES(?,?,?,?,?)",
      id(),
      sid,
      start,
      end,
      forced ? 1 : 0,
    );
  }
  private closeChunk(sid: string) {
    const w = this.writers.get(sid);
    if (!w) return;
    preserveUnverifiedTail(w.path, w.count);
    writeAll(w.fd, wavHeader(w.count), 0);
    ftruncateSync(w.fd, 44 + w.count * 2);
    fsyncSync(w.fd);
    closeSync(w.fd);
    const target = w.path.replace(/\.part$/, "");
    renameSync(w.path, target);
    this.run(
      "UPDATE chunks SET path=?,sealed=1 WHERE id=?",
      relative(this.directory, target).replaceAll("\\", "/"),
      w.chunkId,
    );
    this.writers.delete(sid);
  }
  stop(sid: string, reason?: string) {
    this.closeStream(sid, false, reason);
  }
  pause(sid: string) {
    this.closeStream(sid, true);
  }
  finish() {
    const m = this.meeting;
    if (m.capture_state === "stopped") return;
    if (m.capture_state !== "paused" && m.capture_state !== "interrupted")
      throw new Error("일시중지하거나 중단된 녹음만 종료할 수 있습니다.");
    const latestEnd = Number(this.one("SELECT coalesce(max(start_ms+total_samples/16.0),0) n FROM streams")!.n);
    const endMs = Math.max(latestEnd, Date.now() - Date.parse(m.started_at ?? m.created_at));
    this.transaction(() => {
      this.run("UPDATE pauses SET end_ms=? WHERE end_ms IS NULL", endMs);
      this.run("UPDATE gaps SET end_ms=? WHERE end_ms IS NULL", endMs);
      this.updateMeeting({capture_state: "stopped", ended_at: now()});
    });
    this.writeManifest();
  }
  /**
   * Opens a stream for an attached, already-recorded file. The stream stays in the
   * 'importing' state (invisible to STT and discarded by recovery) until finishImport,
   * so a cancelled or crashed import never leaves partial audio or meeting changes.
   */
  startImport(): string {
    const m = this.meeting;
    if (this.importingStream())
      throw new Error("이미 오디오 파일을 첨부하는 중입니다.");
    if (this.writers.size || m.capture_state === "recording")
      throw new Error("녹음 중에는 오디오 파일을 첨부할 수 없습니다.");
    if (m.capture_state === "stopped")
      throw new Error("녹음이 완료된 회의에는 오디오 파일을 첨부할 수 없습니다.");
    const sid = id();
    // Attached audio continues the meeting timeline directly after existing audio.
    const latestEnd = Number(
      this.one(
        "SELECT coalesce(max(start_ms+total_samples/16.0),0) n FROM streams",
      )!.n,
    );
    this.run(
      "INSERT INTO streams(id,start_ms,state,created_at) VALUES(?,?,'importing',?)",
      sid,
      Math.ceil(latestEnd),
      now(),
    );
    this.planners.set(sid, new UnitPlanner());
    return sid;
  }
  /**
   * Appends a block of 16 kHz mono PCM16 to an importing stream. The block is split into
   * the same ≤8000-sample frames, 60 s chunks and VAD units as live capture, but committed
   * in one transaction without per-frame fsync; chunks are fsynced when sealed.
   */
  appendImport(sid: string, pcm: Uint8Array): { total_samples: number } {
    if (
      !(pcm instanceof Uint8Array) ||
      pcm.length === 0 ||
      pcm.length > IMPORT_BLOCK_MAX_BYTES ||
      pcm.length % 2
    )
      throw new Error("잘못된 오디오 데이터입니다.");
    const stream = this.one("SELECT * FROM streams WHERE id=?", sid);
    if (!stream || stream.state !== "importing")
      throw new Error("진행 중인 오디오 첨부가 아닙니다.");
    if (stream.total_samples + pcm.length / 2 > IMPORT_MAX_SAMPLES)
      throw new Error(
        "오디오 파일이 너무 깁니다. 한 번에 10시간까지 첨부할 수 있습니다.",
      );
    const disk = statfsSync(this.directory);
    if (Number(disk.bavail) * Number(disk.bsize) < 256 * 1024 * 1024)
      throw new Error("저장공간이 부족합니다. 공간을 확보한 뒤 다시 첨부하세요.");
    const planner = this.planners.get(sid) ?? new UnitPlanner(stream.total_samples);
    this.planners.set(sid, planner);
    let cursor: number = stream.total_samples;
    this.transaction(() => {
      let seq = Number(
        this.one(
          "SELECT coalesce(max(seq),-1)+1 n FROM frames WHERE stream_id=?",
          sid,
        )!.n,
      );
      for (let offset = 0; offset < pcm.length; ) {
        const writer = this.writer(sid, cursor);
        const samples = Math.min(
          FRAME_SAMPLES,
          (pcm.length - offset) / 2,
          CHUNK_SAMPLES - writer.count,
        );
        const frame = pcm.subarray(offset, offset + samples * 2);
        writeAll(writer.fd, frame, 44 + writer.count * 2);
        this.run(
          "INSERT INTO frames VALUES(?,?,?,?,?,?)",
          sid,
          seq++,
          writer.chunkId,
          cursor,
          samples,
          sha(frame),
        );
        this.run(
          "UPDATE chunks SET samples=samples+? WHERE id=?",
          samples,
          writer.chunkId,
        );
        for (const c of planner.push(frame, cursor))
          this.addUnit(sid, c.start, c.end, c.forced);
        writer.count += samples;
        cursor += samples;
        offset += samples * 2;
      }
      this.run("UPDATE streams SET total_samples=? WHERE id=?", cursor, sid);
    });
    return { total_samples: cursor };
  }
  /** Seals the attached audio and marks the meeting as a finished recording. */
  finishImport(sid: string) {
    const stream = this.one("SELECT * FROM streams WHERE id=?", sid);
    if (!stream || stream.state !== "importing")
      throw new Error("진행 중인 오디오 첨부가 아닙니다.");
    if (!stream.total_samples)
      throw new Error("첨부한 파일에서 오디오를 찾지 못했습니다.");
    this.closeChunk(sid);
    const end = stream.total_samples;
    const boundary = this.one(
      "SELECT coalesce(max(end_sample),0) n FROM units WHERE stream_id=?",
      sid,
    )!.n;
    const m = this.meeting;
    const finished = Date.now();
    this.transaction(() => {
      this.addUnit(sid, boundary, end);
      this.run("UPDATE streams SET state='closed' WHERE id=?", sid);
      // The file continues the timeline at stream.start_ms, so open pauses/gaps end there.
      this.run("UPDATE gaps SET end_ms=? WHERE end_ms IS NULL", stream.start_ms);
      this.run("UPDATE pauses SET end_ms=? WHERE end_ms IS NULL", stream.start_ms);
      this.updateMeeting({
        // A fresh meeting is dated as if the file's audio ended at import time.
        started_at:
          m.started_at ?? new Date(finished - Math.round(end / 16)).toISOString(),
        ended_at: new Date(finished).toISOString(),
        capture_state: "stopped",
        error: null,
        minutes_state: "draft",
      });
      this.followNewAudio();
    });
    this.planners.delete(sid);
    this.writeManifest();
  }
  /** Removes every trace of an unfinished import (rows and audio files). */
  abortImport(sid: string) {
    const stream = this.one("SELECT state FROM streams WHERE id=?", sid);
    if (stream && stream.state !== "importing") return;
    const writer = this.writers.get(sid);
    if (writer) {
      try {
        closeSync(writer.fd);
      } catch {}
      this.writers.delete(sid);
    }
    this.planners.delete(sid);
    this.transaction(() => {
      this.run("DELETE FROM frames WHERE stream_id=?", sid);
      this.run("DELETE FROM units WHERE stream_id=?", sid);
      this.run("DELETE FROM chunks WHERE stream_id=?", sid);
      this.run("DELETE FROM streams WHERE id=?", sid);
    });
    const audio = join(this.directory, "audio");
    for (const name of readdirSync(audio))
      if (name.startsWith(`${sid}-`)) {
        try {
          unlinkSync(join(audio, name));
        } catch {}
      }
  }
  private closeStream(sid: string, pause: boolean, reason?: string) {
    const stream = this.one("SELECT * FROM streams WHERE id=?", sid);
    if (!stream) return;
    if (stream.state !== "open") return;
    this.closeChunk(sid);
    const end = stream.total_samples;
    const boundary = this.one(
      "SELECT coalesce(max(end_sample),0) n FROM units WHERE stream_id=?",
      sid,
    )!.n;
    this.transaction(() => {
      this.addUnit(sid, boundary, end);
      this.run(
        "UPDATE streams SET state=? WHERE id=?",
        reason ? "interrupted" : "closed",
        sid,
      );
      if (reason)
        this.run(
          "INSERT INTO gaps VALUES(?,?,NULL,?)",
          id(),
          stream.start_ms + end / 16,
          reason,
        );
      if (pause)
        this.run("INSERT INTO pauses VALUES(?,?,NULL)", id(), stream.start_ms + end / 16);
      this.updateMeeting({
        capture_state: pause ? "paused" : reason ? "interrupted" : "stopped",
        ended_at: pause ? null : now(),
        error: reason ?? null,
      });
    });
    this.planners.delete(sid);
    this.writeManifest();
  }
  recover() {
    // An import interrupted by a crash was never committed to the meeting; drop it.
    for (const s of this.rows("SELECT id FROM streams WHERE state='importing'"))
      this.abortImport(s.id);
    for (const c of this.rows("SELECT * FROM chunks WHERE sealed=0")) {
      let file = join(this.directory, c.path);
      if (!existsSync(file) && existsSync(file.replace(/\.part$/, "")))
        file = file.replace(/\.part$/, "");
      if (!existsSync(file)) {
        this.updateMeeting({
          error: "녹음 파일 일부가 없어 확인이 필요합니다.",
        });
        continue;
      }
      let valid = 0;
      for (const frame of this.rows(
        "SELECT * FROM frames WHERE chunk_id=? ORDER BY start_sample",
        c.id,
      )) {
        try {
          const b = readPcm(
            file,
            frame.start_sample - c.start_sample,
            frame.samples,
          );
          if (sha(b) !== frame.hash) break;
          valid = frame.start_sample - c.start_sample + frame.samples;
        } catch {
          break;
        }
      }
      // Only committed, hash-verified frames are claimed as durable. Preserve unverified tail separately.
      preserveUnverifiedTail(file, valid);
      sealWav(file, valid);
      const target = file.replace(/\.part$/, "");
      if (file !== target) renameSync(file, target);
      this.transaction(() => {
        this.run(
          "UPDATE chunks SET path=?,samples=?,sealed=1 WHERE id=?",
          relative(this.directory, target).replaceAll("\\", "/"),
          valid,
          c.id,
        );
        this.run(
          "DELETE FROM frames WHERE chunk_id=? AND start_sample>=?",
          c.id,
          c.start_sample + valid,
        );
      });
    }
    const interrupted = this.rows("SELECT * FROM streams WHERE state='open'");
    for (const stream of interrupted) {
      const end = this.one(
        "SELECT coalesce(max(start_sample+samples),0) n FROM chunks WHERE stream_id=?",
        stream.id,
      )!.n;
      this.run("UPDATE streams SET total_samples=? WHERE id=?", end, stream.id);
    }
    this.discardLostUnits();
    for (const stream of interrupted)
      this.stop(stream.id, "앱 종료로 녹음이 중단되었습니다.");
    this.run(
      "UPDATE units SET state='pending',generation=generation+1,available_at=0 WHERE state='running'",
    );
    this.run(
      "UPDATE work SET state='idle',generation=generation+1 WHERE state='running'",
    );
  }
  /** Audio lost in a crash leaves queued units past the end of the recording. */
  private discardLostUnits() {
    const total = "(SELECT total_samples FROM streams WHERE id=units.stream_id)";
    this.transaction(() => {
      const errors = this.rows(
        `SELECT error FROM units WHERE state!='done' AND end_sample>${total}`,
      ).map((unit) => unit.error);
      this.run(
        `DELETE FROM units WHERE state!='done' AND start_sample>=${total}`,
      );
      this.run(
        `UPDATE units SET end_sample=${total},state='pending',generation=generation+1,attempts=0,available_at=0,error=NULL WHERE state!='done' AND end_sample>${total}`,
      );
      const shown = this.getMeta<{ error?: string }>("meeting")?.error;
      if (shown && errors.includes(shown)) this.updateMeeting({ error: null });
    });
  }
  readRange(sid: string, start: number, end: number): Buffer {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start
    )
      throw new Error("잘못된 음성 범위입니다.");
    const parts: Buffer[] = [];
    let cursor = start;
    for (const c of this.rows(
      "SELECT * FROM chunks WHERE stream_id=? AND start_sample<? AND start_sample+samples>? ORDER BY start_sample",
      sid,
      end,
      start,
    )) {
      const a = Math.max(start, c.start_sample),
        b = Math.min(end, c.start_sample + c.samples);
      if (a !== cursor) throw new Error("녹음 구간이 누락되었습니다.");
      parts.push(
        readPcm(join(this.directory, c.path), a - c.start_sample, b - a),
      );
      cursor = b;
    }
    if (cursor !== end) throw new Error("녹음 구간이 누락되었습니다.");
    return Buffer.concat(parts);
  }
  /** False for units that failed or are waiting for a retry. */
  get hasClaimableUnit(): boolean {
    return !!this.one(`SELECT 1 ${CLAIMABLE} LIMIT 1`, Date.now());
  }
  /**
   * Units with unreadable audio are failed together on the way to the next readable
   * one, so a damaged file delays neither this meeting's other speech nor other meetings.
   */
  claimUnit(): { request: SttRequest; pcm: Buffer } | null {
    const lost: Row[] = [];
    let unit: Row | undefined;
    let audio: ReturnType<MeetingStore["unitAudio"]> = null;
    for (const next of this.rows(
      `SELECT u.*,s.total_samples,s.start_ms ${CLAIMABLE} ORDER BY s.start_ms,u.start_sample LIMIT 500`,
      Date.now(),
    )) {
      audio = this.unitAudio(next);
      if (audio) {
        unit = next;
        break;
      }
      lost.push(next);
    }
    if (lost.length)
      this.transaction(() => {
        for (const item of lost)
          this.recordFailure(
            item,
            `${UNREADABLE} ${clock(item.start_ms + item.start_sample / 16)}~${clock(item.start_ms + item.end_sample / 16)} 구간을 인식하지 못했습니다. 파일이 없거나 손상되었을 수 있습니다.`,
          );
      });
    if (!unit || !audio) {
      if (lost.length) throw new UnreadableAudioError(UNREADABLE);
      return null;
    }
    const { start, end, pcm } = audio;
    const request: SttRequest = {
      type: "start",
      job_id: unit.id,
      attempt_generation: unit.generation + 1,
      stream_id: unit.stream_id,
      purpose: "final",
      sample_rate: 16000,
      input_start_sample: start,
      owned_start_sample: unit.start_sample,
      owned_end_sample: unit.end_sample,
      sample_count: end - start,
      language: "ko",
      glossary: this.meeting.glossary,
    };
    this.run(
      "UPDATE units SET state='running',generation=generation+1 WHERE id=?",
      unit.id,
    );
    return { request, pcm };
  }
  private unitAudio(
    unit: Row,
  ): { start: number; end: number; pcm: Buffer } | null {
    // Damage may be limited to the neighbouring context, so the unit alone is enough.
    for (const context of [SAMPLE_RATE, 0]) {
      const start = Math.max(0, unit.start_sample - context);
      const end = context
        ? Math.min(unit.total_samples, unit.end_sample + context)
        : unit.end_sample;
      if (end < unit.end_sample) continue;
      try {
        return { start, end, pcm: this.readRange(unit.stream_id, start, end) };
      } catch {}
    }
    return null;
  }
  preview(sid: string): { request: SttRequest; pcm: Buffer } | null {
    const s = this.one(
      "SELECT * FROM streams WHERE id=? AND state='open'",
      sid,
    );
    if (!s) return null;
    const start = this.one(
      "SELECT coalesce(max(end_sample),0) n FROM units WHERE stream_id=?",
      sid,
    )!.n;
    const end = s.total_samples;
    if (end - start < 32000) return null;
    const a = Math.max(0, start - SAMPLE_RATE);
    return {
      request: {
        type: "start",
        job_id: `preview-${sid}`,
        attempt_generation: end,
        stream_id: sid,
        purpose: "preview",
        sample_rate: 16000,
        input_start_sample: a,
        owned_start_sample: start,
        owned_end_sample: end,
        sample_count: end - a,
        language: "ko",
        glossary: this.meeting.glossary,
      },
      pcm: this.readRange(sid, a, end),
    };
  }
  acceptStt(request: SttRequest, result: SttResult): boolean {
    return this.transaction(() => {
      const u = this.one("SELECT * FROM units WHERE id=?", request.job_id);
      if (
        !u ||
        u.state !== "running" ||
        u.generation !== request.attempt_generation ||
        result.job_id !== request.job_id ||
        result.attempt_generation !== request.attempt_generation
      )
        return false;
      let validated: SttResult;
      try {
        validated = validateSttResult(result, request);
      } catch {
        throw new Error("인식 결과의 형식이나 시간 범위가 올바르지 않습니다.");
      }
      for (const s of validated.segments) {
        if (!s.text.trim()) continue;
        if (
          !Number.isSafeInteger(s.start_sample) ||
          !Number.isSafeInteger(s.end_sample) ||
          s.end_sample <= s.start_sample ||
          s.start_sample < u.start_sample ||
          s.end_sample > u.end_sample ||
          !Number.isFinite(s.timing_precision_ms) ||
          s.timing_precision_ms <= 0
        )
          throw new Error("인식 결과의 시간 범위가 올바르지 않습니다.");
        const sid = id();
        const text = s.text.trim();
        this.run(
          "INSERT INTO segments VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          sid,
          u.stream_id,
          u.id,
          s.start_sample,
          s.end_sample,
          text,
          text,
          1,
          0,
          s.timing_precision_ms,
          s.needs_review || u.forced ? 1 : 0,
          json(validated.model_info),
        );
        this.run(
          "INSERT INTO segment_revisions VALUES(?,?,?,?)",
          sid,
          1,
          text,
          now(),
        );
        this.run("INSERT INTO changes(segment_id,revision) VALUES(?,1)", sid);
      }
      this.run(
        "UPDATE units SET state='done',error=NULL,result_json=? WHERE id=?",
        json(validated),
        u.id,
      );
      this.bumpTranscript();
      return true;
    });
  }
  failUnit(request: SttRequest, message: string) {
    const u = this.one("SELECT * FROM units WHERE id=?", request.job_id);
    if (
      !u ||
      u.generation !== request.attempt_generation ||
      u.state !== "running"
    )
      return;
    this.recordFailure(u, message);
    this.updateMeeting({ error: message });
  }
  private recordFailure(unit: Row, message: string) {
    const n = unit.attempts + 1;
    this.run(
      "UPDATE units SET state=?,attempts=?,available_at=?,error=? WHERE id=?",
      n >= 3 ? "failed" : "retry",
      n,
      Date.now() + [2000, 5000, 15000][Math.min(n - 1, 2)],
      message,
      unit.id,
    );
  }
  /**
   * Stops the remaining speech and minutes until the user continues or asks for new
   * minutes. The recording and everything recognized so far stay, and answers that are
   * still on their way are ignored. False when nothing was left to stop.
   */
  cancelProcessing(): boolean {
    return this.transaction(() => {
      const waiting = "state IN ('pending','retry','running') AND available_at<?";
      const errors = this.rows(`SELECT error FROM units WHERE ${waiting}`, HELD);
      if (!errors.length && !this.minutesBacklog) return false;
      this.run(
        `UPDATE units SET state='retry',generation=generation+1,attempts=0,available_at=?,error=NULL WHERE ${waiting}`,
        HELD,
        HELD,
      );
      this.run(
        "UPDATE work SET state='idle',generation=generation+1,attempts=0,available_at=?,error=NULL WHERE state!='failed'",
        HELD,
      );
      // Work given up earlier keeps its error, but must not restart by itself either.
      for (const table of ["units", "work"])
        this.run(`UPDATE ${table} SET available_at=? WHERE state='failed'`, HELD);
      const shown = this.getMeta<{ error?: string }>("meeting")?.error;
      if (
        shown &&
        errors.some((unit) => unit.error === shown) &&
        !this.one("SELECT 1 FROM units WHERE error=?", shown)
      )
        this.updateMeeting({ error: null });
      return true;
    });
  }
  /** Releases what cancelProcessing stopped; failed minutes still need a retry. */
  resumeProcessing() {
    this.transaction(() => {
      this.run(
        "UPDATE units SET state='pending',attempts=0,available_at=0,error=NULL WHERE available_at=?",
        HELD,
      );
      this.run("UPDATE work SET available_at=0 WHERE available_at=?", HELD);
    });
  }
  /** Like the other retries, this leaves cancelled work alone. */
  retryTranscription() {
    this.run(
      "UPDATE units SET state='pending',attempts=0,available_at=0,error=NULL WHERE state IN ('failed','retry') AND available_at<?",
      HELD,
    );
    this.updateMeeting({ error: null });
  }
  retry() {
    this.retryTranscription();
    // The limits of the server may have been raised, so start with a full batch again.
    this.batchGrowth = newBatchGrowth();
    this.run(
      "UPDATE work SET state='idle',attempts=0,available_at=0,error=NULL,batch_limit=? WHERE state!='running' AND available_at<?",
      SUMMARY_BATCH,
      HELD,
    );
  }
  retrySummary(): boolean {
    // Connection changes affect failed summaries only, never STT or completed cursors.
    this.batchGrowth = newBatchGrowth();
    const result = this.run(
      "UPDATE work SET state='idle',attempts=0,available_at=0,error=NULL,batch_limit=? WHERE state!='running' AND available_at<? AND (state='failed' OR error IS NOT NULL OR attempts>0)",
      SUMMARY_BATCH,
      HELD,
    );
    return Number(result.changes) > 0;
  }
  private bumpTranscript() {
    const m = this.meeting;
    const seq = this.one("SELECT coalesce(max(seq),0) n FROM changes")!.n;
    this.updateMeeting({
      transcript_revision: m.transcript_revision + 1,
      minutes_state: "draft",
      error: null,
    });
    this.run("UPDATE work SET desired_seq=? WHERE id=1", seq);
  }
  editSegment(segmentId: string, expected: number, text: string) {
    text = text.trim();
    if (!text || text.length > 20000)
      throw new Error("발언 내용을 확인하세요.");
    this.transaction(() => {
      const s = this.one("SELECT * FROM segments WHERE id=?", segmentId);
      if (!s || s.revision !== expected)
        throw new Error("다른 변경이 먼저 반영되었습니다. 다시 열어 주세요.");
      this.run(
        "UPDATE segments SET text=?,revision=revision+1,edited=1 WHERE id=?",
        text,
        segmentId,
      );
      this.run(
        "INSERT INTO segment_revisions VALUES(?,?,?,?)",
        segmentId,
        expected + 1,
        text,
        now(),
      );
      this.run(
        "INSERT INTO changes(segment_id,revision) VALUES(?,?)",
        segmentId,
        expected + 1,
      );
      for (const item of this.items()) {
        if (item.evidence.some((e) => e.segment_id === segmentId)) {
          item.needs_review = true;
          this.saveItem(item, false);
        }
      }
      this.bumpTranscript();
    });
  }
  private saveItem(item: SummaryItem, newRevision = true) {
    if (newRevision) item.revision++;
    this.run(
      "INSERT INTO items VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      item.id,
      json(item),
    );
    if (newRevision)
      this.run(
        "INSERT INTO item_revisions VALUES(?,?,?,?)",
        item.id,
        item.revision,
        json(item),
        now(),
      );
  }
  editItem(itemId: string, expected: number, patch: Partial<SummaryItem>) {
    this.transaction(() => {
      const existing = this.items().find((i) => i.id === itemId);
      if (!existing || existing.revision !== expected)
        throw new Error("다른 변경이 먼저 반영되었습니다. 다시 열어 주세요.");
      const allowed = [
        "title",
        "detail",
        "state",
        "assignee_text",
        "due_text",
        "invalidated",
      ];
      for (const key of Object.keys(patch))
        if (!allowed.includes(key))
          throw new Error("허용되지 않은 수정입니다.");
      const changed = {
        ...existing,
        ...patch,
        manual_locked: true,
        needs_review: false,
      };
      if (
        !states[changed.kind]?.includes(changed.state) ||
        !changed.title.trim() ||
        changed.title.length > 200 ||
        changed.detail.length > 2000
      )
        throw new Error("항목 내용을 확인하세요.");
      this.saveItem(changed);
      const revision = this.meeting.summary_revision + 1;
      this.updateMeeting({
        summary_revision: revision,
        minutes_state: "draft",
      });
      // Manual edits create no snapshot; keep a bounded full copy for the change history.
      this.run(
        "INSERT INTO minutes_edits VALUES(?,?,?,?)",
        id(),
        revision,
        now(),
        json(this.items()),
      );
      this.run(
        "DELETE FROM minutes_edits WHERE id NOT IN (SELECT id FROM minutes_edits ORDER BY revision DESC,created_at DESC LIMIT ?)",
        MINUTES_EDIT_LIMIT,
      );
    });
  }
  private versionItems(payload: unknown): SummaryItem[] {
    try {
      return parseVersionItems(parse(payload));
    } catch {
      return [];
    }
  }
  /** Snapshots (automatic/final/approved) and manual-edit versions, newest first. */
  minutesHistory(): MinutesHistoryEntry[] {
    const current = this.meeting.summary_revision;
    const snapshots = this.rows(
      "SELECT * FROM snapshots WHERE approved_at IS NOT NULL OR id IN (SELECT id FROM snapshots ORDER BY revision DESC LIMIT ?)",
      MINUTES_HISTORY_LIMIT,
    ).map((r) => ({
      id: r.id,
      revision: r.revision,
      kind: r.kind,
      created_at: r.created_at,
      approved_at: r.approved_at,
      partial: !!r.partial,
      items: this.versionItems(r.payload),
    }));
    const edits = this.rows(
      "SELECT * FROM minutes_edits ORDER BY revision DESC,created_at DESC LIMIT ?",
      MINUTES_HISTORY_LIMIT,
    ).map((r) => ({
      id: r.id,
      revision: r.revision,
      created_at: r.created_at,
      items: this.versionItems(r.payload),
    }));
    return buildMinutesHistory(snapshots, edits, current);
  }
  minutesVersion(versionId: string): MinutesVersion {
    const current = this.meeting.summary_revision;
    const snapshot = this.one("SELECT * FROM snapshots WHERE id=?", versionId);
    if (snapshot) {
      const items = this.versionItems(snapshot.payload);
      return {
        entry: snapshotEntry(
          {
            id: snapshot.id,
            revision: snapshot.revision,
            kind: snapshot.kind,
            created_at: snapshot.created_at,
            approved_at: snapshot.approved_at,
            partial: !!snapshot.partial,
            items,
          },
          current,
        ),
        items,
      };
    }
    const edit = this.one("SELECT * FROM minutes_edits WHERE id=?", versionId);
    if (!edit) throw new Error("회의록 버전을 찾을 수 없습니다.");
    const items = this.versionItems(edit.payload);
    return {
      entry: editEntry(
        {
          id: edit.id,
          revision: edit.revision,
          created_at: edit.created_at,
          items,
        },
        current,
      ),
      items,
    };
  }
  requestSummary(final: boolean, partial = false) {
    const m = this.meeting;
    const hasGaps = Number(this.one("SELECT count(*) n FROM gaps")!.n) > 0;
    if (final && (m.capture_state === "recording" || m.capture_state === "paused"))
      throw new Error("녹음을 종료한 후 최종 회의록을 생성하세요.");
    if (final && (m.pending_units || hasGaps) && !partial)
      throw new Error(
        "녹음 또는 인식이 누락된 구간이 있습니다. 재시도하거나 누락을 확인하세요.",
      );
    this.transaction(() => {
      // An explicit new request supersedes an in-flight attempt; normal appends only raise desired_seq.
      this.run(
        "UPDATE work SET final_requested=?,manual_requested=?,partial_allowed=?,final_revision=NULL,final_cursor=0,state='idle',generation=generation+1,attempts=0,available_at=0,error=NULL WHERE id=1",
        final ? 1 : 0,
        final ? 0 : 1,
        partial ? 1 : 0,
      );
      if (!final) this.run("UPDATE work SET processed_seq=0 WHERE id=1");
      this.invalidateDraft();
    });
  }
  prepareSummary(): {
    request: SummaryRequest;
    generation: number;
    base: number;
    through: number;
    fullRevision: number;
    final: boolean;
    last: boolean;
    /** Utterances summarized for the first time, without their context. */
    size: number;
  } | null {
    let w = this.work;
    const m = this.meeting;
    if (
      w.state === "running" ||
      w.state === "failed" ||
      w.available_at > Date.now()
    )
      return null;
    const final = !!w.final_requested;
    if (
      !final &&
      ((!m.auto_summary && !w.manual_requested) ||
        w.desired_seq <= w.processed_seq)
    )
      return null;
    if (
      final &&
      (m.capture_state === "recording" || m.capture_state === "paused" ||
        (m.pending_units && !w.partial_allowed))
    )
      return null;
    const all = this.detail().segments;
    if (final && w.final_revision !== m.transcript_revision) {
      this.run(
        "UPDATE work SET final_revision=?,final_cursor=0,final_max=? WHERE id=1",
        m.transcript_revision,
        all.length,
      );
      w = this.work;
    }
    const from = final ? w.final_cursor : w.processed_seq;
    const changes = final
      ? all.slice(from, from + w.batch_limit).map((segment, index) => ({
          seq: from + index + 1,
          segment_id: segment.id,
        }))
      : this.rows(
          "SELECT * FROM changes WHERE seq>? ORDER BY seq LIMIT ?",
          from,
          w.batch_limit,
        );
    const through = changes.length ? changes.at(-1)!.seq : from;
    const selected = new Set(changes.map((r) => r.segment_id));
    if (!changes.length && !final) return null;
    const firstChanged = all.find((segment) => selected.has(segment.id));
    if (firstChanged) {
      const context = all
        .filter(
          (segment) =>
            segment.end_ms <= firstChanged.start_ms &&
            segment.end_ms >= firstChanged.start_ms - 90000,
        )
        .slice(-Math.max(1, Math.min(6, Math.floor(w.batch_limit / 2))));
      for (const segment of context) selected.add(segment.id);
    }
    // Revisit source-linked or text-related topics; unrelated item histories must not grow every input forever.
    const sourceText = all
      .filter((segment) => selected.has(segment.id))
      .map((segment) => segment.text)
      .join(" ")
      .toLocaleLowerCase();
    const related = this.items().filter(
      (item) =>
        !item.invalidated &&
        (item.evidence.some((e) => selected.has(e.segment_id)) ||
          (
            item.title.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []
          ).some((term) => sourceText.includes(term))),
    );
    for (const item of related)
      for (const e of item.evidence) selected.add(e.segment_id);
    const segments = all
      .filter((s) => selected.has(s.id))
      .map((s) => ({
        id: s.id,
        revision: s.revision,
        text: s.text,
        start_sample: s.start_sample,
        end_sample: s.end_sample,
      }));
    const current = new Map(segments.map((segment) => [segment.id, segment]));
    const historical = new Map<string, SummaryRequest["segments"][number]>();
    for (const item of related)
      for (const reference of item.evidence) {
        const segment = current.get(reference.segment_id);
        if (!segment || segment.revision === reference.revision) continue;
        const prior = this.one(
          "SELECT text FROM segment_revisions WHERE segment_id=? AND revision=?",
          reference.segment_id,
          reference.revision,
        );
        if (!prior)
          throw new Error(
            "이전 근거 발언을 찾을 수 없습니다. 회의 파일을 확인하세요.",
          );
        historical.set(`${segment.id}:${reference.revision}`, {
          ...segment,
          revision: reference.revision,
          text: prior.text,
        });
      }
    const generation = w.generation + 1;
    this.run(
      "UPDATE work SET state='running',generation=? WHERE id=1",
      generation,
    );
    return {
      request: {
        request_id: id(),
        mode: final ? "final" : "live",
        segments,
        prior_segments: [...historical.values()],
        items: related,
        meeting_date: meetingDate(m.started_at ?? m.created_at),
        timezone: "Asia/Seoul",
        glossary: m.glossary,
      },
      generation,
      base: m.summary_revision,
      through,
      fullRevision: m.transcript_revision,
      final,
      last: through >= (final ? w.final_max : w.desired_seq),
      size: changes.length,
    };
  }
  acceptSummary(
    task: NonNullable<ReturnType<MeetingStore["prepareSummary"]>>,
    result: SummaryResult,
  ): boolean {
    return this.transaction(() => {
      const w = this.work;
      if (w.generation !== task.generation || w.state !== "running")
        return false;
      const stale =
        this.meeting.summary_revision !== task.base ||
        (task.final &&
          (this.meeting.transcript_revision !== task.fullRevision ||
            this.meeting.capture_state === "recording" || this.meeting.capture_state === "paused" ||
            !w.final_requested)) ||
        task.request.segments.some(
          (s) =>
            this.one("SELECT revision FROM segments WHERE id=?", s.id)
              ?.revision !== s.revision,
        );
      if (stale) {
        this.run("UPDATE work SET state='idle',final_revision=NULL WHERE id=1");
        return false;
      }
      const refs = new Map(
        task.request.segments.map((s) => [s.id, s.revision]),
      );
      const inputItems = new Set(task.request.items.map((i) => i.id));
      if (!Array.isArray(result.changes) || result.changes.length > 12)
        throw new Error("요약 결과 형식이 올바르지 않습니다.");
      // Ids for new items are fixed up front so links may point forward within one response.
      const newIds = new Map<string, string>();
      for (const c of result.changes)
        if (c.op === "add" && typeof c.client_key === "string")
          newIds.set(c.client_key, id());
      const stored = new Map(this.items().map((i) => [i.id, i]));
      const kindOf = new Map<string, SummaryItem["kind"]>(
        [...stored.values()].map((i) => [i.id, i.kind]),
      );
      for (const c of result.changes)
        if (c.op === "add" && typeof c.client_key === "string")
          kindOf.set(newIds.get(c.client_key)!, c.kind);
      const graph = new Map(
        [...stored.values()].map((i) => [i.id, derivedIds(i.derived_from_item_ids)]),
      );
      // Validation already dropped unknown/ambiguous references; re-check against the store anyway.
      const linkTarget = (ref: unknown): string | null => {
        if (typeof ref !== "string") return null;
        const created = newIds.get(ref);
        if (created && !inputItems.has(ref)) return created;
        return !created && inputItems.has(ref) && stored.has(ref) ? ref : null;
      };
      for (const c of result.changes) {
        if (
          !["add", "update", "invalidate"].includes(c.op) ||
          !states[c.kind]?.includes(c.state) ||
          typeof c.title !== "string" ||
          !c.title.trim() ||
          c.title.length > 200 ||
          typeof c.detail !== "string" ||
          c.detail.length > 2000 ||
          !Array.isArray(c.evidence) ||
          !c.evidence.length ||
          c.evidence.some((e) => refs.get(e.segment_id) !== e.revision)
        )
          throw new Error("요약의 근거나 형식이 올바르지 않습니다.");
        if (c.op !== "add" && (!c.item_id || !inputItems.has(c.item_id)))
          throw new Error("요약 수정 대상이 올바르지 않습니다.");
        const existing = c.item_id
          ? this.items().find((i) => i.id === c.item_id)
          : undefined;
        if (existing?.manual_locked)
          throw new Error("사용자가 잠근 항목을 수정하려 했습니다.");
        if (c.supersedes_item_id && !inputItems.has(c.supersedes_item_id))
          throw new Error("대체할 근거 항목이 없습니다.");
        const itemId =
          existing?.id ??
          (typeof c.client_key === "string" ? newIds.get(c.client_key) : undefined) ??
          id();
        // Null/absent links keep what is stored, so manual edits and old servers never erase them.
        const topicRef = c.kind === "topic" ? null : linkTarget(c.topic_item_id);
        const topic =
          topicRef && topicRef !== itemId && kindOf.get(topicRef) === "topic"
            ? topicRef
            : (existing?.topic_item_id ?? null);
        const derived: string[] = [];
        for (const ref of Array.isArray(c.derived_from_item_ids)
          ? c.derived_from_item_ids
          : []) {
          const source = linkTarget(ref);
          if (
            derived.length < MAX_DERIVED_LINKS &&
            source &&
            !derived.includes(source) &&
            canDeriveFrom(c.kind, kindOf.get(source)!) &&
            !reaches(graph, source, itemId)
          )
            derived.push(source);
        }
        if (derived.length) graph.set(itemId, derived);
        const keptDerived = derived.length
          ? derived
          : derivedIds(existing?.derived_from_item_ids);
        const item: SummaryItem = {
          id: itemId,
          revision: existing?.revision ?? 0,
          kind: c.kind,
          state: c.state,
          title: c.title,
          detail: c.detail,
          assignee_text: c.assignee_text,
          due_text: c.due_text,
          due_at: c.due_at,
          evidence: c.evidence,
          supersedes_item_id: c.supersedes_item_id ?? null,
          ...(topic ? { topic_item_id: topic } : {}),
          ...(keptDerived.length ? { derived_from_item_ids: keptDerived } : {}),
          manual_locked: existing?.manual_locked ?? false,
          needs_review: false,
          invalidated: c.op === "invalidate",
        };
        this.saveItem(item);
      }
      const revision = this.meeting.summary_revision + 1;
      const completedFinal = task.final && task.last;
      const partial =
        !!this.meeting.pending_units ||
        Number(this.one("SELECT count(*) n FROM gaps")!.n) > 0;
      this.run(
        "INSERT INTO snapshots VALUES(?,?,?,?,?,NULL,?,?)",
        id(),
        revision,
        task.fullRevision,
        completedFinal ? "final" : "live",
        now(),
        partial ? 1 : 0,
        json(this.items()),
      );
      this.updateMeeting({
        summary_revision: revision,
        minutes_state: completedFinal ? "review_ready" : "draft",
        error: null,
      });
      this.growBatch(task.size, w.batch_limit);
      if (task.final)
        this.run(
          "UPDATE work SET state='idle',attempts=0,error=NULL,final_cursor=?,final_requested=?,processed_seq=CASE WHEN ? THEN desired_seq ELSE processed_seq END WHERE id=1",
          task.through,
          completedFinal ? 0 : 1,
          completedFinal ? 1 : 0,
        );
      else
        this.run(
          "UPDATE work SET state='idle',attempts=0,error=NULL,processed_seq=?,manual_requested=CASE WHEN ?>=desired_seq THEN 0 ELSE manual_requested END WHERE id=1",
          task.through,
          task.through,
        );
      return true;
    });
  }
  /** Only a full batch shows that this size fits, so only that allows a larger one. */
  private growBatch(size: number, limit: number) {
    if (size < limit || limit >= SUMMARY_BATCH) return;
    const growth = this.batchGrowth;
    if (growth.from !== null) growth.patience = 1;
    growth.from = null;
    if (++growth.full < growth.patience) return;
    growth.full = 0;
    growth.from = limit;
    this.run(
      "UPDATE work SET batch_limit=? WHERE id=1",
      Math.min(SUMMARY_BATCH, limit + Math.max(1, Math.floor(limit / 2))),
    );
  }
  /** The next smaller batch after `sent` utterances were too many. */
  private shrinkBatch(sent: number): number {
    const growth = this.batchGrowth;
    const { from } = growth;
    growth.from = null;
    growth.full = 0;
    // Half of what was sent: half of an unused limit would repeat the same request.
    if (from === null || sent <= from) return Math.max(1, Math.floor(sent / 2));
    // Only the growth failed. Return to the size that fits and wait longer each time.
    growth.patience = Math.min(MAX_BATCH_PATIENCE, growth.patience * 2);
    return from;
  }
  /** `stopped` marks a request that was too large, and is the message once it cannot shrink. */
  failSummary(
    task: NonNullable<ReturnType<MeetingStore["prepareSummary"]>>,
    message: string,
    stopped: string | null = null,
  ) {
    const w = this.work;
    if (w.generation !== task.generation || w.state !== "running") return;
    const limit =
      stopped === null
        ? w.batch_limit
        : this.shrinkBatch(Math.min(w.batch_limit, task.size));
    const reduced = limit < w.batch_limit;
    const attempts = reduced ? 0 : w.attempts + 1;
    // A smaller input is a different attempt, not a repeat of the same transient failure.
    // At one source segment the required evidence cannot be discarded merely to fit.
    const exhausted = stopped !== null && !reduced;
    const failed = exhausted || attempts >= 3;
    this.run(
      "UPDATE work SET state=?,attempts=?,available_at=?,batch_limit=?,error=? WHERE id=1",
      failed ? "failed" : "idle",
      attempts,
      reduced ? 0 : Date.now() + [2000, 5000, 15000][Math.min(attempts - 1, 2)],
      limit,
      exhausted ? stopped : message,
    );
  }
  approve(expected: number, acknowledgeGaps = false) {
    this.transaction(() => {
      const m = this.meeting;
      const s = this.one(
        "SELECT * FROM snapshots WHERE kind='final' ORDER BY revision DESC LIMIT 1",
      );
      const w = this.work;
      if (
        !s ||
        m.capture_state === "recording" || m.capture_state === "paused" ||
        m.summary_revision !== expected ||
        s.revision !== expected ||
        s.transcript_revision !== m.transcript_revision ||
        w.state === "running" ||
        w.final_requested ||
        w.manual_requested ||
        w.processed_seq < w.desired_seq
      )
        throw new Error("최신 녹취록을 반영한 최종 회의록을 먼저 생성하세요.");
      if (
        (m.pending_units ||
          s.partial ||
          Number(this.one("SELECT count(*) n FROM gaps")!.n)) &&
        !acknowledgeGaps
      )
        throw new Error("누락된 녹음 또는 인식 구간을 확인해야 합니다.");
      if (this.items().some((i) => !i.invalidated && i.needs_review))
        throw new Error("재확인이 필요한 항목을 먼저 검토하세요.");
      if (!s.approved_at)
        this.run("UPDATE snapshots SET approved_at=? WHERE id=?", now(), s.id);
      this.updateMeeting({ minutes_state: "approved" });
    });
  }
  audioClip(segmentId: string): Buffer {
    const s = this.one("SELECT * FROM segments WHERE id=?", segmentId);
    if (!s) throw new Error("발언을 찾을 수 없습니다.");
    const total = this.one(
      "SELECT total_samples FROM streams WHERE id=?",
      s.stream_id,
    )!.total_samples;
    const pcm = this.readRange(
      s.stream_id,
      Math.max(0, s.start_sample - SAMPLE_RATE),
      Math.min(total, s.end_sample + SAMPLE_RATE),
    );
    return Buffer.concat([wavHeader(pcm.length / 2), pcm]);
  }
  markdown(kind: "transcript" | "minutes"): string {
    const d = this.detail();
    const m = d.meeting;
    const header = `# ${m.title}\n\n- 날짜: ${m.started_at ?? m.created_at}\n- 인식: ${m.stt_mode === "local" ? "이 PC" : m.stt_mode === "openai" ? "원격 Whisper (OpenAI 호환)" : "서버"}\n`;
    if (kind === "transcript")
      return (
        header +
        "\n" +
        d.segments
          .map(
            (s) =>
              `[${Math.floor(s.start_ms / 60000)}:${String(Math.floor(s.start_ms / 1000) % 60).padStart(2, "0")}] ${s.text}`,
          )
          .join("\n\n") +
        "\n"
      );
    const snap = d.snapshots.find((s) => s.revision === m.summary_revision);
    let out =
      header +
      `- 상태: ${m.minutes_state === "approved" ? "사용자 확정" : "자동 초안·미확정"}\n- 버전: ${m.summary_revision}\n`;
    if (m.pending_units || snap?.partial || d.gaps.length)
      out += "\n> 일부 녹음 또는 인식 구간이 누락되었습니다.\n";
    for (const [key, label] of EXPORT_KIND_ORDER.map(
      (kind) => [kind, ITEM_KIND_LABELS[kind]] as const,
    )) {
      const items = d.items.filter((i) => i.kind === key && !i.invalidated);
      if (!items.length) continue;
      out += `\n## ${label}\n\n`;
      for (const i of items) {
        out += `- **${i.title}** — ${i.detail}\n`;
        if (i.kind === "action")
          out += `  담당: ${i.assignee_text ?? "미정"} / 기한: ${i.due_text ?? "미정"}\n`;
        out += `  상태: ${itemStateLabel(i.state)} / 근거: ${i.evidence
          .map((e) => {
            const s = d.segments.find((s) => s.id === e.segment_id);
            return s
              ? `${Math.floor(s.start_ms / 60000)}:${String(Math.floor(s.start_ms / 1000) % 60).padStart(2, "0")} (${e.segment_id}@${e.revision})`
              : `${e.segment_id}@${e.revision}`;
          })
          .join(", ")}\n`;
      }
    }
    if (!d.items.length)
      out += "\n인식된 발언 또는 생성된 회의록 항목이 없습니다.\n";
    return out;
  }
  async backupTo(path: string) {
    if (this.meeting.capture_state === "recording")
      throw new Error("녹음 종료 후 내보내세요.");
    await backup(this.db, path);
  }
  allAudio() {
    return this.rows("SELECT * FROM streams ORDER BY start_ms").map((s) => ({
      id: s.id,
      start_ms: s.start_ms,
      pcm: this.readRange(s.id, 0, s.total_samples),
    }));
  }
  close() {
    for (const s of this.rows("SELECT id FROM streams WHERE state='importing'"))
      this.abortImport(s.id);
    for (const sid of this.writers.keys())
      this.stop(sid, "앱 종료로 녹음이 중단되었습니다.");
    this.db.close();
  }
}
