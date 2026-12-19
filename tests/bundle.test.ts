import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { unzipSync, zipSync } from "fflate";
import { exportBundle, importBundle } from "../src/core/bundle.ts";
import { MeetingStore } from "../src/core/store.ts";

const roots: string[] = [];
async function fixture() {
  const base = resolve(".test-data");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "bundle-adversarial-"));
  roots.push(root);
  const store = new MeetingStore(join(root, "original"), {
    title: "가상 회의 묶음 시험",
    stt_mode: "server",
    auto_summary: false,
    glossary: [],
  });
  const sid = store.start();
  store.append(sid, Buffer.alloc(16000));
  store.stop(sid);
  const id = store.meeting.id;
  const archive = join(root, "valid.meetive");
  await exportBundle(store, archive);
  store.close();
  return {
    root,
    id,
    sid,
    archive,
    entries: unzipSync(readFileSync(archive)),
    destination: join(root, "imported"),
  };
}
function save(
  root: string,
  entries: Record<string, Uint8Array>,
  name = "malformed.meetive",
) {
  const archive = join(root, name);
  writeFileSync(archive, zipSync(entries, { level: 0 }));
  return archive;
}
function refreshManifest(entries: Record<string, Uint8Array>) {
  const manifest = JSON.parse(
    Buffer.from(entries["manifest.json"]).toString("utf8"),
  );
  manifest.files = Object.entries(entries)
    .filter(([path]) => path !== "manifest.json")
    .map(([path, data]) => ({
      path,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    }));
  entries["manifest.json"] = Buffer.from(JSON.stringify(manifest));
}
function mutateDatabase(
  root: string,
  entries: Record<string, Uint8Array>,
  mutate: (db: DatabaseSync) => void,
) {
  const file = join(root, "edited.sqlite");
  writeFileSync(file, entries["meeting.sqlite"]);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=OFF;");
    mutate(db);
  } finally {
    db.close();
  }
  entries["meeting.sqlite"] = readFileSync(file);
  refreshManifest(entries);
}
function assertNoImportedData(destination: string) {
  assert.deepEqual(existsSync(destination) ? readdirSync(destination) : [], []);
}

test("bundle rejects traversal entries without writing outside its staging directory", async () => {
  const f = await fixture();
  f.entries["../escaped.wav"] = Buffer.from("must not be written");
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /경로/,
  );
  assert.equal(existsSync(join(f.destination, "escaped.wav")), false);
  assert.equal(existsSync(join(f.root, "escaped.wav")), false);
  assertNoImportedData(f.destination);
});

test("bundle verifies content hashes before importing modified audio", async () => {
  const f = await fixture();
  const audio = Object.keys(f.entries).find((path) =>
    path.startsWith("audio/"),
  )!;
  f.entries[audio][44] ^= 0xff;
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /검증에 실패/,
  );
  assertNoImportedData(f.destination);
});

test("bundle rejects an unsupported archive format version", async () => {
  const f = await fixture();
  const manifest = JSON.parse(
    Buffer.from(f.entries["manifest.json"]).toString("utf8"),
  );
  manifest.version = 2;
  f.entries["manifest.json"] = Buffer.from(JSON.stringify(manifest));
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /지원하지 않는/,
  );
  assertNoImportedData(f.destination);
});

test("bundle rejects an unsupported SQLite schema even with a correct archive hash", async () => {
  const f = await fixture();
  mutateDatabase(f.root, f.entries, (db) =>
    db.prepare("UPDATE meta SET value='999' WHERE key='schema_version'").run(),
  );
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /DB 버전/,
  );
  assertNoImportedData(f.destination);
});

test("bundle rejects a malicious stream identifier despite valid checksums and foreign keys", async () => {
  const f = await fixture();
  mutateDatabase(f.root, f.entries, (db) => {
    db.prepare("UPDATE streams SET id=? WHERE id=?").run("../outside", f.sid);
    for (const table of ["chunks", "frames", "units", "segments"])
      db.prepare(`UPDATE ${table} SET stream_id=? WHERE stream_id=?`).run(
        "../outside",
        f.sid,
      );
  });
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /stream/,
  );
  assertNoImportedData(f.destination);
});

test("duplicate meeting import never changes existing local files", async () => {
  const f = await fixture();
  mkdirSync(f.destination, { recursive: true });
  const marker = join(f.destination, "keep.txt");
  writeFileSync(marker, "existing local data");
  const originalAudio = Object.keys(f.entries).find((path) =>
    path.startsWith("audio/"),
  )!;
  const before = createHash("sha256")
    .update(readFileSync(join(f.root, "original", originalAudio)))
    .digest("hex");
  await assert.rejects(
    importBundle(f.archive, f.destination, new Set([f.id])),
    /덮어쓰지/,
  );
  assert.deepEqual(readdirSync(f.destination), ["keep.txt"]);
  assert.equal(readFileSync(marker, "utf8"), "existing local data");
  assert.equal(
    createHash("sha256")
      .update(readFileSync(join(f.root, "original", originalAudio)))
      .digest("hex"),
    before,
  );
});

test("bundle rejects imported SQL triggers that would execute when recording resumes", async () => {
  const f = await fixture();
  mutateDatabase(f.root, f.entries, (db) =>
    db.exec(
      "CREATE TRIGGER sqliteXwipe_transcript AFTER INSERT ON frames BEGIN DELETE FROM segments; END;",
    ),
  );
  await assert.rejects(
    importBundle(save(f.root, f.entries), f.destination, new Set()),
    /스키마/,
  );
  assertNoImportedData(f.destination);
});

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
