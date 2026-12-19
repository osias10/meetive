import {
  createReadStream,
  mkdirSync,
  readFileSync,
  statSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Zip, ZipDeflate, ZipPassThrough, Unzip, UnzipInflate } from "fflate";
import { DatabaseSync } from "node:sqlite";
import { MeetingStore } from "./store.ts";
import { writeAll } from "./audio.ts";
import { STT_MODES } from "../shared/contracts.ts";

const safeId = /^[a-zA-Z0-9-]{1,100}$/;
const audioPath = /^audio\/[a-zA-Z0-9-]+\.wav$/;
const archivePath =
  /^(manifest\.json|meeting\.sqlite|audio\/[a-zA-Z0-9-]+\.wav)$/;
const fileLimit = 128 * 1024 * 1024,
  totalLimit = 4 * 1024 * 1024 * 1024;
async function digest(path: string) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

// Bounded synchronous writes run in the storage worker and apply disk backpressure.
export async function exportBundle(store: MeetingStore, destination: string) {
  if (store.meeting.capture_state === "recording")
    throw new Error("녹음 종료 후 내보내세요.");
  const temporary = await mkdtemp(join(tmpdir(), "meetive-export-"));
  const partial = destination + "." + randomUUID() + ".part";
  let fd: number | undefined;
  try {
    const database = join(temporary, "meeting.sqlite");
    await store.backupTo(database);
    const db = new DatabaseSync(database, { readOnly: true });
    let files: string[];
    try {
      files = (
        db.prepare("SELECT path FROM chunks ORDER BY path").all() as {
          path: string;
        }[]
      ).map((r) => r.path);
    } finally {
      db.close();
    }
    if (files.some((path) => !audioPath.test(path)))
      throw new Error("녹음 파일 경로를 확인하세요.");
    const entries = [
      { path: "meeting.sqlite", source: database },
      ...files.map((path) => ({ path, source: join(store.directory, path) })),
    ];
    const manifest = {
      format: "meetive-bundle",
      version: 1,
      meeting_id: store.meeting.id,
      files: await Promise.all(
        entries.map(async (f) => ({
          path: f.path,
          bytes: statSync(f.source).size,
          sha256: await digest(f.source),
        })),
      ),
    };
    if (
      entries.length > 9999 ||
      manifest.files.some((f) => f.bytes > fileLimit) ||
      manifest.files.reduce((n, f) => n + f.bytes, 0) > totalLimit
    )
      throw new Error(
        "묶음 상한은 파일당 128MiB, 전체 4GiB입니다. 녹음과 문서를 따로 내보내세요.",
      );
    fd = openSync(partial, "wx");
    let position = 0;
    const zip = new Zip((error, data) => {
      if (error) throw error;
      writeAll(fd!, data, position);
      position += data.length;
    });
    const manifestEntry = new ZipDeflate("manifest.json", { level: 6 });
    zip.add(manifestEntry);
    manifestEntry.push(Buffer.from(JSON.stringify(manifest)), true);
    for (const entry of entries) {
      const archive = new ZipPassThrough(entry.path);
      zip.add(archive);
      for await (const chunk of createReadStream(entry.source, {
        highWaterMark: 64 * 1024,
      }))
        archive.push(chunk as Buffer, false);
      archive.push(new Uint8Array(), true);
    }
    zip.end();
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    await rename(partial, destination);
  } finally {
    if (fd !== undefined) closeSync(fd);
    await rm(temporary, { recursive: true, force: true });
    await rm(partial, { force: true });
  }
}

function validateDatabase(path: string, meetingId: string, seen: Set<string>) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF;");
    const allowedTables = new Set([
      "meta",
      "streams",
      "chunks",
      "frames",
      "units",
      "segments",
      "segment_revisions",
      "changes",
      "items",
      "item_revisions",
      "snapshots",
      "work",
      "gaps",
    ]);
    const objects = db
      .prepare(
        "SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
      )
      .all() as { name: string; type: string }[];
    // The pause table is an additive v1 migration; older archives remain valid.
    const hasPauses = objects.some((object) => object.name === "pauses");
    if (hasPauses) allowedTables.add("pauses");
    // Manual-edit history is another additive v1 table; archives from before it stay valid.
    const hasMinutesEdits = objects.some(
      (object) => object.name === "minutes_edits",
    );
    if (hasMinutesEdits) allowedTables.add("minutes_edits");
    if (
      objects.some(
        (object) => object.type !== "table" || !allowedTables.has(object.name),
      ) ||
      objects.length !== allowedTables.size
    )
      throw new Error("회의 DB 스키마에 허용되지 않은 객체가 있습니다.");
    const schema = db
      .prepare("SELECT value FROM meta WHERE key='schema_version'")
      .get() as { value: string } | undefined;
    if (!schema || JSON.parse(schema.value) !== 1)
      throw new Error("지원하지 않는 회의 DB 버전입니다.");
    const check = db.prepare("PRAGMA integrity_check").get() as Record<
      string,
      unknown
    >;
    if (
      Object.values(check)[0] !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").all().length
    )
      throw new Error("회의 DB가 손상되었습니다.");
    const m = JSON.parse(
      (
        db.prepare("SELECT value FROM meta WHERE key='meeting'").get() as {
          value: string;
        }
      ).value,
    );
    if (
      m.id !== meetingId ||
      !safeId.test(m.id) ||
      !["ready", "stopped", "interrupted", "paused"].includes(m.capture_state) ||
      !STT_MODES.includes(m.stt_mode) ||
      typeof m.title !== "string" ||
      m.title.length > 200 ||
      typeof m.auto_summary !== "boolean" ||
      !Array.isArray(m.glossary) ||
      m.glossary.length > 100 ||
      m.glossary.some((x: unknown) => typeof x !== "string" || x.length > 100)
    )
      throw new Error("회의 정보가 올바르지 않습니다.");
    if (m.capture_state === "paused" && !hasPauses)
      throw new Error("일시중지 정보가 올바르지 않습니다.");
    if (hasPauses) {
      const pauses = db.prepare("SELECT id,start_ms,end_ms FROM pauses ORDER BY start_ms").all() as any[];
      let previousEnd = -1;
      for (const pause of pauses) {
        if (!safeId.test(pause.id) || !Number.isFinite(pause.start_ms) || pause.start_ms < 0 ||
            pause.start_ms < previousEnd || pause.start_ms > Number.MAX_SAFE_INTEGER ||
            (pause.end_ms !== null && (!Number.isFinite(pause.end_ms) || pause.end_ms < pause.start_ms || pause.end_ms > Number.MAX_SAFE_INTEGER)))
          throw new Error("일시중지 시간 정보가 올바르지 않습니다.");
        previousEnd = pause.end_ms ?? Infinity;
      }
      const open = pauses.filter((pause) => pause.end_ms === null).length;
      if (open !== (m.capture_state === "paused" ? 1 : 0))
        throw new Error("일시중지 상태가 회의 정보와 일치하지 않습니다.");
    }
    if (hasMinutesEdits) {
      const edits = db
        .prepare("SELECT id,revision,created_at,length(payload) size FROM minutes_edits")
        .all() as any[];
      if (
        edits.length > 1000 ||
        edits.some(
          (edit) =>
            typeof edit.id !== "string" ||
            !safeId.test(edit.id) ||
            !Number.isSafeInteger(edit.revision) ||
            edit.revision < 0 ||
            typeof edit.created_at !== "string" ||
            edit.created_at.length > 64 ||
            !Number.isSafeInteger(edit.size) ||
            edit.size > 16 * 1024 * 1024,
        )
      )
        throw new Error("회의록 변경 이력이 올바르지 않습니다.");
    }
    const streams = new Map(
      (db.prepare("SELECT * FROM streams").all() as any[]).map((s) => [
        s.id,
        s,
      ]),
    );
    for (const s of streams.values())
      if (
        !safeId.test(s.id) ||
        !["closed", "interrupted"].includes(s.state) ||
        !Number.isSafeInteger(s.total_samples) ||
        s.total_samples < 0 ||
        !Number.isSafeInteger(s.start_ms) ||
        s.start_ms < 0
      )
        throw new Error("녹음 stream 정보가 올바르지 않습니다.");
    const offsets = new Map<string, number>();
    const chunkPaths = new Set<string>();
    for (const c of db
      .prepare("SELECT * FROM chunks ORDER BY stream_id,start_sample")
      .all() as any[]) {
      if (
        !safeId.test(c.id) ||
        !streams.has(c.stream_id) ||
        !audioPath.test(c.path) ||
        !seen.has(c.path) ||
        chunkPaths.has(c.path) ||
        c.sealed !== 1 ||
        !Number.isSafeInteger(c.samples) ||
        c.samples < 0 ||
        c.samples > 960000 ||
        c.start_sample !== (offsets.get(c.stream_id) ?? 0)
      )
        throw new Error("녹음 참조가 올바르지 않습니다.");
      const b = readFileSync(join(dirname(path), c.path));
      if (
        b.length !== 44 + c.samples * 2 ||
        b.toString("ascii", 0, 4) !== "RIFF" ||
        b.toString("ascii", 8, 12) !== "WAVE" ||
        b.readUInt16LE(20) !== 1 ||
        b.readUInt16LE(22) !== 1 ||
        b.readUInt32LE(24) !== 16000 ||
        b.readUInt16LE(34) !== 16 ||
        b.readUInt32LE(40) !== c.samples * 2
      )
        throw new Error("WAV 녹음 형식이 올바르지 않습니다.");
      chunkPaths.add(c.path);
      offsets.set(c.stream_id, c.start_sample + c.samples);
    }
    for (const s of streams.values())
      if ((offsets.get(s.id) ?? 0) !== s.total_samples)
        throw new Error("녹음 길이가 일치하지 않습니다.");
    if (
      [...seen].filter((p) => p.startsWith("audio/")).length !== chunkPaths.size
    )
      throw new Error("참조되지 않는 녹음 파일이 있습니다.");
    for (const u of db.prepare("SELECT * FROM units").all() as any[]) {
      const s = streams.get(u.stream_id);
      if (
        !safeId.test(u.id) ||
        !s ||
        !Number.isSafeInteger(u.start_sample) ||
        !Number.isSafeInteger(u.end_sample) ||
        u.start_sample < 0 ||
        u.end_sample <= u.start_sample ||
        u.end_sample > s.total_samples ||
        !["pending", "retry", "running", "done", "failed"].includes(u.state)
      )
        throw new Error("인식 작업 범위가 올바르지 않습니다.");
    }
    for (const s of db
      .prepare("SELECT stream_id,start_sample,end_sample FROM segments")
      .all() as any[]) {
      const stream = streams.get(s.stream_id);
      if (
        !stream ||
        !Number.isSafeInteger(s.start_sample) ||
        !Number.isSafeInteger(s.end_sample) ||
        s.start_sample < 0 ||
        s.end_sample < s.start_sample ||
        s.end_sample > stream.total_samples
      )
        throw new Error("발언의 녹음 근거가 올바르지 않습니다.");
    }
  } finally {
    db.close();
  }
}

export async function importBundle(
  source: string,
  root: string,
  existingIds: Set<string>,
): Promise<string> {
  mkdirSync(root, { recursive: true });
  const temp = await mkdtemp(join(root, ".import-"));
  let total = 0;
  const entries = new Set<string>();
  const openFiles = new Set<number>();
  let failure: Error | undefined;
  try {
    const unzip = new Unzip((file) => {
      const path = file.name;
      if (
        !archivePath.test(path) ||
        entries.has(path) ||
        entries.size >= 10000 ||
        (file.originalSize !== undefined && file.originalSize > fileLimit)
      ) {
        failure = new Error("올바르지 않은 회의 묶음 경로 또는 크기입니다.");
        return;
      }
      entries.add(path);
      mkdirSync(dirname(join(temp, path)), { recursive: true });
      const fd = openSync(join(temp, path), "wx");
      openFiles.add(fd);
      let bytes = 0;
      file.ondata = (error, data, final) => {
        if (failure) return;
        if (error) {
          failure = error;
          return;
        }
        const limit = path === "manifest.json" ? 4 * 1024 * 1024 : fileLimit;
        if (bytes + data.length > limit || total + data.length > totalLimit) {
          failure = new Error("회의 묶음의 크기 상한을 초과했습니다.");
          return;
        }
        writeAll(fd, data, bytes);
        bytes += data.length;
        total += data.length;
        if (final) {
          fsyncSync(fd);
          closeSync(fd);
          openFiles.delete(fd);
        }
      };
      file.start();
    });
    unzip.register(UnzipInflate);
    for await (const data of createReadStream(source, {
      highWaterMark: 16 * 1024,
    })) {
      unzip.push(data as Buffer, false);
      if (failure) throw failure;
    }
    unzip.push(new Uint8Array(), true);
    if (failure) throw failure;
    if (openFiles.size) throw new Error("회의 묶음이 불완전합니다.");
    const manifest = JSON.parse(
      readFileSync(join(temp, "manifest.json"), "utf8"),
    );
    if (
      manifest.format !== "meetive-bundle" ||
      manifest.version !== 1 ||
      typeof manifest.meeting_id !== "string" ||
      !safeId.test(manifest.meeting_id) ||
      !Array.isArray(manifest.files) ||
      manifest.files.length + 1 !== entries.size ||
      !entries.has("meeting.sqlite")
    )
      throw new Error("지원하지 않는 회의 묶음입니다.");
    if (existingIds.has(manifest.meeting_id))
      throw new Error(
        "이미 이 PC에 있는 회의입니다. 기존 회의를 덮어쓰지 않습니다.",
      );
    const seen = new Set<string>();
    for (const f of manifest.files) {
      if (
        typeof f.path !== "string" ||
        !entries.has(f.path) ||
        seen.has(f.path) ||
        f.path === "manifest.json" ||
        !Number.isSafeInteger(f.bytes) ||
        f.bytes < 0 ||
        typeof f.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(f.sha256)
      )
        throw new Error("회의 파일 목록이 올바르지 않습니다.");
      seen.add(f.path);
      const path = join(temp, f.path);
      if (statSync(path).size !== f.bytes || (await digest(path)) !== f.sha256)
        throw new Error("회의 파일 검증에 실패했습니다.");
    }
    validateDatabase(join(temp, "meeting.sqlite"), manifest.meeting_id, seen);
    const final = join(root, randomUUID());
    await rename(temp, final);
    return final;
  } catch (e) {
    for (const fd of openFiles) closeSync(fd);
    await rm(temp, { recursive: true, force: true });
    throw e;
  }
}
