import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SttRequest } from "../src/shared/contracts.ts";
import { STT_MODES } from "../src/shared/contracts.ts";
import {
  buildTranscriptionForm,
  mapWhisperResponse,
  normalizeWhisperModel,
  normalizeWhisperUrl,
  pcmToWavBuffer,
  whisperHttpError,
  whisperPrompt,
  whisperTranscriptionsUrl,
  WhisperApiTranscriber,
} from "../src/inference/whisper-api.ts";
import { validateSttResult } from "../src/inference/validation.ts";
import { whisperConnectionError } from "../src/shared/whisper-errors.ts";
import { plaintextWhisperUrlRisk } from "../src/shared/whisper-url.ts";
import { hasSpeechEnergy } from "../src/core/audio.ts";
import { exportBundle, importBundle } from "../src/core/bundle.ts";
import { MeetingStore } from "../src/core/store.ts";

const request: SttRequest = {
  type: "start",
  job_id: "job-1",
  attempt_generation: 3,
  stream_id: "stream-1",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 32000,
  owned_start_sample: 48000,
  owned_end_sample: 80000,
  sample_count: 64000,
  language: "ko",
  glossary: ["Meetive", "회의록"],
};
const pcm = new Uint8Array(request.sample_count * 2).fill(7);
// Same classification the worker uses to decide on indefinite retry.
const transient = (code: string) =>
  /CONNECTION|DISCONNECTED|SEND_FAILED|TIMEOUT|ALREADY_RUNNING|BUSY|UNAVAILABLE|NOT_READY/.test(code);

test("Whisper URL policy: http or https to any host, no credentials/query/fragment", () => {
  assert.equal(normalizeWhisperUrl(""), "");
  assert.equal(normalizeWhisperUrl("  "), "");
  assert.equal(normalizeWhisperUrl("https://w.example.com"), "https://w.example.com");
  assert.equal(normalizeWhisperUrl("https://w.example.com/"), "https://w.example.com");
  assert.equal(normalizeWhisperUrl("https://w.example.com/v1"), "https://w.example.com");
  assert.equal(normalizeWhisperUrl("https://w.example.com/v1/"), "https://w.example.com");
  assert.equal(normalizeWhisperUrl("https://w.example.com/proxy/v1"), "https://w.example.com/proxy");
  assert.equal(normalizeWhisperUrl("http://localhost:8000/v1"), "http://localhost:8000");
  assert.equal(normalizeWhisperUrl("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
  assert.equal(normalizeWhisperUrl("http://[::1]:9000/v1"), "http://[::1]:9000");
  assert.equal(
    whisperTranscriptionsUrl("https://api.openai.com/v1"),
    "https://api.openai.com/v1/audio/transcriptions",
  );
  assert.equal(
    whisperTranscriptionsUrl("http://localhost:8000"),
    "http://localhost:8000/v1/audio/transcriptions",
  );
  for (const [allowed, expected] of [
    ["http://192.168.0.10:8000/v1", "http://192.168.0.10:8000"],
    ["http://10.0.0.1", "http://10.0.0.1"],
    ["http://172.31.255.255:8000", "http://172.31.255.255:8000"],
    ["http://192.168.1", "http://192.168.0.1"], // WHATWG IPv4 shorthand is canonicalized first
    ["http://[fd12:3456::1]:8000", "http://[fd12:3456::1]:8000"],
    // Plain http to any host is allowed for this mode (user decision).
    ["http://whisper.local:8000/v1", "http://whisper.local:8000"],
    ["http://gpu-server", "http://gpu-server"],
    ["http://8.8.8.8/v1/", "http://8.8.8.8"],
    ["http://172.32.0.1", "http://172.32.0.1"],
    ["http://whisper.example.com/proxy/v1", "http://whisper.example.com/proxy"],
    ["https://gpu-server/v1", "https://gpu-server"],
  ] as const)
    assert.equal(normalizeWhisperUrl(allowed), expected, allowed);
  // Warning classification: none for https/loopback, LAN wording for private literals,
  // stronger wording for hostnames and public IPs.
  for (const [value, risk] of [
    ["", null], ["not a url", null], ["https://8.8.8.8", null], ["https://whisper.local", null],
    ["http://localhost:8000", null], ["http://127.0.0.1", null], ["http://[::1]:9000", null],
    ["http://192.168.0.10:8000/v1", "lan"], ["http://10.1.2.3", "lan"], ["http://172.16.0.1", "lan"],
    ["http://172.31.255.255", "lan"], ["http://[fd12::1]", "lan"], ["http://[fe80::1]", "lan"],
    ["http://172.15.255.255", "public"], ["http://172.32.0.1", "public"], ["http://0.0.0.0:8000", "public"],
    ["http://169.254.169.254", "public"], ["http://100.64.0.1", "public"], ["http://8.8.8.8", "public"],
    ["http://whisper.local", "public"], ["http://gpu-server:8000", "public"],
    ["http://192.168.0.10.nip.io", "public"], ["http://[fd::1]", "public"],
    ["http://[::ffff:192.168.0.1]", "public"],
  ] as const)
    assert.equal(plaintextWhisperUrlRisk(value), risk, value);
  for (const bad of [
    "http://user:pw@192.168.0.10",
    "http://key@whisper.local",
    "http://whisper.local/v1?key=1",
    "http://whisper.local/#x",
    "ftp://localhost/",
    "ws://localhost:8000",
    "https://user:pass@w.example.com",
    "https://key@w.example.com",
    "https://w.example.com/v1?key=1",
    "https://w.example.com/#x",
    "not a url",
  ])
    assert.throws(() => normalizeWhisperUrl(bad), /INVALID_WHISPER_URL/, bad);
  assert.throws(() => whisperTranscriptionsUrl(""), /WHISPER_URL_REQUIRED/);
  assert.equal(normalizeWhisperModel(""), "whisper-1");
  assert.equal(normalizeWhisperModel(" large-v3-turbo "), "large-v3-turbo");
  assert.throws(() => normalizeWhisperModel("a\nb"), /INVALID_WHISPER_MODEL/);
  assert.throws(() => normalizeWhisperModel("x".repeat(257)), /INVALID_WHISPER_MODEL/);
  assert.throws(() => normalizeWhisperModel(3), /INVALID_WHISPER_MODEL/);
});

test("request form carries WAV, model, language, verbose_json, segment granularity, temperature and prompt", async () => {
  assert.equal(whisperPrompt([]), "");
  assert.equal(whisperPrompt(["Meetive", "  회의록 ", "", "OKR  목표"]), "Meetive, 회의록, OKR 목표");
  // 5 words per term: the 200-word bound admits exactly 40 whole terms.
  const many = Array.from({ length: 60 }, () => "a b c d e");
  assert.equal(whisperPrompt(many).split(", ").length, 40);
  const long = Array.from({ length: 50 }, () => "가".repeat(30));
  const byChars = whisperPrompt(long);
  assert.ok(byChars.length <= 800);
  assert.ok(byChars.split(", ").every((term) => term === "가".repeat(30)));

  const wav = pcmToWavBuffer(new Uint8Array([1, 0, 2, 0]));
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString(), "RIFF");
  assert.equal(Buffer.from(wav).readUInt16LE(22), 1);
  assert.equal(Buffer.from(wav).readUInt32LE(24), 16000);
  assert.equal(Buffer.from(wav).readUInt16LE(34), 16);
  assert.equal(Buffer.from(wav).readUInt32LE(40), 4);
  assert.throws(() => pcmToWavBuffer(new Uint8Array(3)), /INVALID_PCM/);

  const form = buildTranscriptionForm(wav, "large-v3-turbo", "Meetive, 회의록");
  assert.equal(form.get("model"), "large-v3-turbo");
  assert.equal(form.get("language"), "ko");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.deepEqual(form.getAll("timestamp_granularities[]"), ["segment"]);
  assert.equal(form.get("temperature"), "0");
  assert.equal(form.get("prompt"), "Meetive, 회의록");
  const file = form.get("file") as File;
  assert.equal(file.name, "audio.wav");
  assert.equal(file.type, "audio/wav");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), wav);
  const plain = buildTranscriptionForm(wav, "whisper-1", "", "json");
  assert.equal(plain.get("response_format"), "json");
  assert.equal(plain.has("timestamp_granularities[]"), false);
  assert.equal(plain.has("prompt"), false);
});

test("verbose_json seconds map to owned sample ranges like the local transcriber", () => {
  const result = mapWhisperResponse(
    {
      text: "…",
      segments: [
        // Entirely inside the leading context (input 32000..48000): dropped from segments.
        { start: 0, end: 0.9, text: " 앞 문맥 " },
        // Inside the owned range: 1.2 s → 32000 + 19200.
        { start: 1.2, end: 2.5, text: " 첫 발언입니다. " },
        { start: 2.6, end: 2.9, text: "   " },
        // Crosses the owned end (80000 = 3.0 s): clamped and flagged.
        { start: 2.8, end: 3.6, text: "경계 발언" },
        // Past the end of the uploaded audio: ignored.
        { start: 9, end: 10, text: "환각" },
      ],
    },
    request,
    "large-v3-turbo",
  );
  assert.deepEqual(result.segments, [
    { start_sample: 51200, end_sample: 72000, text: "첫 발언입니다.", timing_precision_ms: 1000 },
    { start_sample: 76800, end_sample: 80000, text: "경계 발언", timing_precision_ms: 1000, needs_review: true },
  ]);
  assert.equal(result.raw_segments!.length, 3);
  assert.deepEqual(result.raw_segments![0], {
    start_sample: 32000, end_sample: 46400, text: " 앞 문맥 ", timing_precision_ms: 1000, needs_review: true,
  });
  assert.deepEqual(result.model_info, {
    engine: "openai-compatible/audio-transcriptions", model: "large-v3-turbo", revision: "unknown",
  });
  assert.equal(result.job_id, "job-1");
  assert.equal(result.attempt_generation, 3);
  assert.deepEqual(validateSttResult(result, request), result);
});

test("plain json text becomes one owned segment; silence and garbage are distinguished", () => {
  const plain = mapWhisperResponse({ text: " 시간 정보 없는 결과 " }, request, "whisper-1");
  assert.deepEqual(plain.segments, [
    { start_sample: 48000, end_sample: 80000, text: "시간 정보 없는 결과", timing_precision_ms: 2000 },
  ]);
  assert.deepEqual(plain.raw_segments, [
    { start_sample: 32000, end_sample: 96000, text: " 시간 정보 없는 결과 ", timing_precision_ms: 4000 },
  ]);
  // verbose_json from a server that returned no segments but some text.
  assert.equal(mapWhisperResponse({ text: "문장", segments: [] }, request, "m").segments.length, 1);
  for (const silence of [{ text: "" }, { text: "  ", segments: [] }, { text: "", segments: null }])
    assert.deepEqual(mapWhisperResponse(silence, request, "m").segments, []);
  for (const garbage of [
    null, "text", 42, [], {}, { segments: {} }, { text: 3 },
    { segments: [{ start: 0, end: 1 }] },
    { segments: [{ start: "0", end: 1, text: "a" }] },
    { segments: [{ start: Number.NaN, end: 1, text: "a" }] },
    { segments: [{ start: -1, end: 1, text: "a" }] },
    { segments: [null] },
    { segments: Array.from({ length: 2001 }, () => ({ start: 1.2, end: 1.3, text: "a" })) },
    { text: "a".repeat(20001) },
  ])
    assert.throws(() => mapWhisperResponse(garbage, request, "m"), /INVALID_WHISPER_API_RESULT/, JSON.stringify(garbage)?.slice(0, 80));
});

test("HTTP errors map to retryable or terminal codes without echoing server text", () => {
  const cases: [number, unknown, string, boolean][] = [
    [401, { error: { message: "Incorrect API key sk-secret" } }, "WHISPER_API_AUTH_FAILED", false],
    [403, undefined, "WHISPER_API_AUTH_FAILED", false],
    [404, { error: { message: "Not Found" } }, "WHISPER_API_ENDPOINT_NOT_FOUND", false],
    [405, undefined, "WHISPER_API_ENDPOINT_NOT_FOUND", false],
    [404, { error: { code: "model_not_found", message: "The model `x` does not exist" } }, "WHISPER_API_MODEL_NOT_FOUND", false],
    [400, { detail: "Model 'large-v9' is not installed" }, "WHISPER_API_MODEL_NOT_FOUND", false],
    [400, { error: { message: "Currently only support response_format `text` or `json`" } }, "WHISPER_API_FORMAT_UNSUPPORTED", false],
    [400, { error: { message: "bad audio" } }, "WHISPER_API_REQUEST_REJECTED", false],
    [422, "unprocessable", "WHISPER_API_REQUEST_REJECTED", false],
    [413, undefined, "WHISPER_API_INPUT_TOO_LARGE", false],
    [408, undefined, "WHISPER_API_TIMEOUT", true],
    [429, { error: { type: "rate_limit" } }, "WHISPER_API_BUSY", true],
    [429, { error: { code: "insufficient_quota" } }, "WHISPER_API_QUOTA_EXCEEDED", false],
    [500, undefined, "WHISPER_API_UNAVAILABLE", true],
    [503, undefined, "WHISPER_API_UNAVAILABLE", true],
    [302, undefined, "WHISPER_API_REDIRECT_REJECTED", false],
  ];
  for (const [status, body, code, retry] of cases) {
    const error = whisperHttpError(status, body, null);
    assert.equal(error.message, code, `${status}`);
    assert.equal(transient(error.message), retry, `${status} ${code}`);
    assert.doesNotMatch(whisperConnectionError(error), /sk-secret|Incorrect/);
  }
  assert.equal(whisperHttpError(429, {}, "7").retryAfterMs, 7000);
  for (const code of ["WHISPER_API_CONNECTION_FAILED"]) assert.ok(transient(code));
  assert.match(whisperConnectionError(new Error("WHISPER_API_AUTH_FAILED")), /키 오류/);
  assert.match(whisperConnectionError(new Error("WHISPER_API_ENDPOINT_NOT_FOUND")), /주소\/경로 오류/);
  assert.match(whisperConnectionError(new Error("something else")), /원격 Whisper/);
});

interface Received {
  url: string;
  headers: IncomingMessage["headers"];
  form: FormData;
}
async function mockServer(
  t: TestContext,
  handle: (received: Received, response: ServerResponse) => void,
) {
  const received: Received[] = [];
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", async () => {
      const form = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": incoming.headers["content-type"] ?? "" },
      }).formData().catch(() => new FormData());
      const entry = { url: incoming.url!, headers: incoming.headers, form };
      received.push(entry);
      handle(entry, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/v1/`, received };
}
const json = (response: ServerResponse, status: number, body: unknown, headers = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

test("end-to-end transcription against a mock OpenAI-compatible server", async (t) => {
  const server = await mockServer(t, (_received, response) =>
    json(response, 200, {
      task: "transcribe", language: "korean", duration: 4, text: "첫 발언입니다.",
      segments: [{ id: 0, seek: 0, start: 1.2, end: 2.5, text: " 첫 발언입니다.", tokens: [1, 2], avg_logprob: -0.2, no_speech_prob: 0.01 }],
    }));
  const keyed = new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "test-key", model: "" });
  const result = await keyed.transcribe(request, pcm);
  assert.deepEqual(result.segments, [
    { start_sample: 51200, end_sample: 72000, text: "첫 발언입니다.", timing_precision_ms: 1000 },
  ]);
  assert.equal(result.model_info.model, "whisper-1");
  const [first] = server.received;
  assert.equal(first.url, "/v1/audio/transcriptions");
  assert.equal(first.headers.authorization, "Bearer test-key");
  assert.match(first.headers["content-type"]!, /^multipart\/form-data; boundary=/);
  assert.equal(first.headers["transfer-encoding"], undefined);
  assert.ok(Number(first.headers["content-length"]) > pcm.length);
  assert.equal(first.form.get("model"), "whisper-1");
  assert.equal(first.form.get("language"), "ko");
  assert.equal(first.form.get("response_format"), "verbose_json");
  assert.equal(first.form.get("timestamp_granularities[]"), "segment");
  assert.equal(first.form.get("temperature"), "0");
  assert.equal(first.form.get("prompt"), "Meetive, 회의록");
  const file = first.form.get("file") as File;
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.length, 44 + pcm.length);
  assert.deepEqual(new Uint8Array(bytes.subarray(44)), pcm);

  // No key: no Authorization header at all; preview purpose is sent the same way.
  const anonymous = new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "", model: "large-v3-turbo" });
  const preview = await anonymous.transcribe(
    { ...request, purpose: "preview", job_id: "preview-stream-1", glossary: [] }, pcm);
  assert.equal(preview.segments.length, 1);
  assert.equal(server.received[1].headers.authorization, undefined);
  assert.equal(server.received[1].form.has("prompt"), false);
  assert.equal(server.received[1].form.get("model"), "large-v3-turbo");

  assert.deepEqual(await anonymous.testConnection(), { format: "verbose_json" });
  const probe = server.received[2].form.get("file") as File;
  assert.equal(probe.size, 44 + 32000);
  assert.ok(new Uint8Array(await probe.arrayBuffer()).subarray(44).every((byte) => byte === 0));
});

test("transport failures: status mapping, redirects, size cap, timeout and cancellation", async (t) => {
  let mode = "";
  let redirectFollowed = false;
  const server = await mockServer(t, (received, response) => {
    if (received.url.startsWith("/elsewhere")) {
      redirectFollowed = true;
      return json(response, 200, { text: "followed" });
    }
    if (mode === "401") return json(response, 401, { error: { message: "Incorrect API key provided: test-key" } });
    if (mode === "404") { response.writeHead(404); return response.end("Not Found"); }
    if (mode === "503") return json(response, 503, { error: "loading" });
    if (mode === "redirect") { response.writeHead(307, { Location: "/elsewhere" }); return response.end(); }
    if (mode === "large") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write(`{"text":"${"가".repeat(800_000)}`);
      return response.end(`${"나".repeat(10)}"}`);
    }
    if (mode === "html") { response.writeHead(200, { "Content-Type": "text/html" }); return response.end("<html>ok</html>"); }
    if (mode === "hang") return; // never answers
    json(response, 200, { text: "" });
  });
  const client = (timeoutMs?: number) =>
    new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "test-key", model: "whisper-1", timeoutMs });
  const expect = async (
    value: string,
    code: RegExp | ((error: Error) => boolean),
    timeoutMs?: number,
  ) => {
    mode = value;
    await assert.rejects(client(timeoutMs).transcribe(request, pcm), code, value);
  };
  // Exact code only: the server's message (which echoes the key) never propagates.
  await expect("401", (error) => error.message === "WHISPER_API_AUTH_FAILED");
  await expect("404", /WHISPER_API_ENDPOINT_NOT_FOUND/);
  await expect("503", /WHISPER_API_UNAVAILABLE/);
  await expect("redirect", /WHISPER_API_REDIRECT_REJECTED/);
  assert.equal(redirectFollowed, false);
  await expect("large", /WHISPER_API_RESPONSE_TOO_LARGE/);
  await expect("html", /INVALID_WHISPER_API_RESULT/);
  await expect("hang", /WHISPER_API_TIMEOUT/, 200);
  mode = "hang";
  const controller = new AbortController();
  const pending = client().transcribe(request, pcm, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, /STT_CANCELLED/);
  mode = "ok";
  assert.deepEqual((await client().transcribe(request, pcm)).segments, []);
  await assert.rejects(
    new WhisperApiTranscriber({ serverUrl: "http://127.0.0.1:1/v1", apiKey: "", model: "" }).transcribe(request, pcm),
    /WHISPER_API_CONNECTION_FAILED/,
  );
  assert.throws(() => new WhisperApiTranscriber({ serverUrl: "", apiKey: "", model: "" }), /WHISPER_URL_REQUIRED/);
  assert.throws(() => new WhisperApiTranscriber({ serverUrl: "http://k@8.8.8.8", apiKey: "", model: "" }), /INVALID_WHISPER_URL/);
  assert.ok(new WhisperApiTranscriber({ serverUrl: "http://whisper.example.com/v1", apiKey: "k", model: "" }));
  assert.ok(new WhisperApiTranscriber({ serverUrl: "http://10.0.0.2/v1", apiKey: "k", model: "" }));
  assert.throws(() => new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "a\nb", model: "" }), /WHISPER_API_KEY_INVALID/);
  await assert.rejects(client().transcribe({ ...request, sample_count: 1 }, pcm), /INVALID_STT_REQUEST/);
});

test("servers that reject verbose_json fall back to plain json once per server and model", async (t) => {
  const server = await mockServer(t, (received, response) => {
    if (received.form.get("response_format") === "verbose_json")
      return json(response, 400, { error: { message: "Currently only support response_format `text` or `json`" } });
    json(response, 200, { text: "단순 결과" });
  });
  const client = new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "", model: "openai/whisper-large-v3" });
  const first = await client.transcribe(request, pcm);
  assert.deepEqual(first.segments.map((segment) => segment.text), ["단순 결과"]);
  assert.deepEqual(server.received.map((entry) => entry.form.get("response_format")), ["verbose_json", "json"]);
  await client.transcribe(request, pcm);
  assert.equal(server.received.length, 3);
  assert.equal(server.received[2].form.get("response_format"), "json");
  assert.deepEqual(await client.testConnection(), { format: "json" });
});

test("connection test requires parseable JSON with text or segments", async (t) => {
  let body: unknown = { ok: true };
  const server = await mockServer(t, (_received, response) => json(response, 200, body));
  const client = new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "", model: "" });
  await assert.rejects(client.testConnection(), /INVALID_WHISPER_API_RESULT/);
  body = { text: "" };
  assert.deepEqual(await client.testConnection(), { format: "verbose_json" });
});

test("openai meetings are a valid mode and round-trip through .meetive bundles", async () => {
  assert.deepEqual([...STT_MODES], ["server", "local", "openai"]);
  const root = mkdtempSync(join(tmpdir(), "meetive-whisper-bundle-"));
  try {
    const store = new MeetingStore(join(root, "original"), {
      title: "원격 Whisper 묶음", stt_mode: "openai", auto_summary: false, glossary: ["용어"],
    });
    const sid = store.start();
    store.append(sid, Buffer.alloc(16000));
    store.stop(sid);
    const archive = join(root, "openai.meetive");
    await exportBundle(store, archive);
    store.close();
    const imported = await importBundle(archive, join(root, "imported"), new Set());
    const reopened = new MeetingStore(imported);
    try {
      assert.equal(reopened.meeting.stt_mode, "openai");
      assert.equal(reopened.meeting.title, "원격 Whisper 묶음");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** PCM16 mono sine at the given RMS (amplitude = rms * sqrt(2)) for `samples` samples. */
function tone(samples: number, rms: number): Buffer {
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++)
    out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * rms * Math.SQRT2 * 32767), i * 2);
  return out;
}

test("energy gate: 100 ms at RMS >= 0.004 counts as speech, less does not", () => {
  assert.equal(hasSpeechEnergy(new Uint8Array(32000)), false);
  assert.equal(hasSpeechEnergy(tone(16000, 0.003)), false); // -50 dBFS hum/noise floor
  assert.equal(hasSpeechEnergy(tone(320 * 4, 0.02)), false); // 80 ms click
  assert.equal(hasSpeechEnergy(tone(320 * 5, 0.0045)), true); // 100 ms of very quiet speech
  // Windows need not be contiguous.
  const scattered = Buffer.concat(Array.from({ length: 5 }, () => Buffer.concat([tone(320, 0.01), Buffer.alloc(6400)])));
  assert.equal(hasSpeechEnergy(scattered), true);
});

test("silent owned audio completes as silence without a request; quiet speech is still sent", async (t) => {
  const server = await mockServer(t, (_received, response) =>
    json(response, 200, { text: "조용한 발언", segments: [{ start: 1.1, end: 1.6, text: "조용한 발언" }] }));
  const client = new WhisperApiTranscriber({ serverUrl: server.url, apiKey: "", model: "m" });
  const owned = (request.owned_start_sample - request.input_start_sample) * 2;
  const silent = new Uint8Array(pcm.length);
  for (const purpose of ["final", "preview"] as const) {
    const result = await client.transcribe({ ...request, purpose }, silent);
    assert.deepEqual(result.segments, []);
    assert.deepEqual(result.raw_segments, []);
    assert.equal(result.model_info.engine, "openai-compatible/audio-transcriptions/silence-skipped");
    assert.deepEqual(validateSttResult(result, request), result);
  }
  // Loud speech only in the context margins does not belong to this unit.
  const contextOnly = Buffer.alloc(pcm.length);
  tone(16000, 0.1).copy(contextOnly, 0);
  assert.deepEqual((await client.transcribe(request, contextOnly)).segments, []);
  assert.equal(server.received.length, 0);

  // 200 ms at RMS 0.005 (below the planner's 0.008 speech level) inside the owned range.
  const quiet = Buffer.alloc(pcm.length);
  tone(3200, 0.005).copy(quiet, owned + 1600 * 2);
  const heard = await client.transcribe(request, quiet);
  assert.equal(server.received.length, 1);
  assert.deepEqual(heard.segments.map((segment) => segment.text), ["조용한 발언"]);
});
