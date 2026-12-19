import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { WebSocketServer } from "ws";
import type {
  SttRequest,
  SummaryRequest,
  SummaryResult,
} from "../src/shared/contracts.ts";
import {
  installVerifiedArtifact,
  verifyFileSync,
} from "../src/inference/models.ts";
import { normalizeWhisperJson, pcmToWav } from "../src/inference/local.ts";
import {
  inferenceUrl,
  RemoteTranscriber,
  SummaryClient,
} from "../src/inference/remote.ts";
import {
  validateSttResult,
  validateSummaryResult,
} from "../src/inference/validation.ts";

const request: SttRequest = {
  type: "start",
  job_id: "job-1",
  attempt_generation: 2,
  stream_id: "stream-1",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 32000,
  owned_start_sample: 40000,
  owned_end_sample: 56000,
  sample_count: 32000,
  language: "ko",
  glossary: [],
};
const summaryRequest: SummaryRequest = {
  request_id: "summary-1",
  mode: "live",
  meeting_date: "2026-10-10",
  timezone: "Asia/Seoul",
  glossary: [],
  items: [],
  segments: [
    {
      id: "segment-1",
      revision: 2,
      text: "다음 회의에서 다시 검토합니다.",
      start_sample: 0,
      end_sample: 16000,
    },
  ],
};
const summaryResult: SummaryResult = {
  model_info: { engine: "fixture", model: "fixture", revision: "1" },
  changes: [
    {
      op: "add",
      client_key: "new-1",
      kind: "topic",
      state: "active",
      title: "추가 검토",
      detail: "",
      assignee_text: null,
      due_text: null,
      due_at: null,
      evidence: [{ segment_id: "segment-1", revision: 2 }],
    },
  ],
};

test("PCM WAV header preserves archived sample count and byte content", () => {
  const pcm = Buffer.from([0, 0, 255, 127, 0, 128]);
  const wav = pcmToWav(pcm);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
  assert.throws(() => pcmToWav(new Uint8Array(3)), /INVALID_PCM/);
});

test("normalization offsets local times and excludes context outside ownership", () => {
  const result = normalizeWhisperJson(
    {
      transcription: [
        { text: "앞 문맥", offsets: { from: 0, to: 400 } },
        { text: "회의 내용", offsets: { from: 600, to: 1200 } },
        { text: "뒤 문맥", offsets: { from: 1600, to: 2000 } },
      ],
    },
    request,
  );
  assert.deepEqual(result.segments, [
    {
      text: "회의 내용",
      start_sample: 41600,
      end_sample: 51200,
      timing_precision_ms: 1000,
    },
  ]);
});

test("a crossing utterance uses token ownership and flags approximate boundaries", () => {
  const result = normalizeWhisperJson(
    {
      transcription: [
        {
          text: "이전 현재 다음",
          offsets: { from: 0, to: 1900 },
          tokens: [
            { text: "이전", offsets: { from: 0, to: 400 } },
            { text: " 현재", offsets: { from: 400, to: 1300 } },
            { text: " 다음", offsets: { from: 1600, to: 1900 } },
          ],
        },
      ],
    },
    request,
  );
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].text, "현재");
  assert.equal(result.segments[0].start_sample, request.owned_start_sample);
  assert.equal(result.segments[0].needs_review, true);
  assert.deepEqual(result.raw_segments, [
    {
      text: "이전 현재 다음",
      start_sample: request.input_start_sample,
      end_sample: request.input_start_sample + 1900 * 16,
      timing_precision_ms: 1000,
      needs_review: true,
    },
  ]);
});

test("raw model utterances allow input context but reject times outside the supplied PCM", () => {
  const result = normalizeWhisperJson(
    {
      transcription: [
        { text: "원본 문맥과 현재", offsets: { from: 0, to: 1900 } },
      ],
    },
    request,
  );
  assert.equal(
    result.raw_segments![0].start_sample,
    request.input_start_sample,
  );
  assert.equal(
    validateSttResult(result, request).raw_segments![0].text,
    "원본 문맥과 현재",
  );
  assert.throws(
    () =>
      validateSttResult(
        {
          ...result,
          raw_segments: [
            {
              ...result.raw_segments![0],
              start_sample: request.input_start_sample - 1,
            },
          ],
        },
        request,
      ),
    /INVALID_STT_RESULT/,
  );
  assert.throws(
    () =>
      validateSttResult(
        {
          ...result,
          raw_segments: [
            {
              ...result.raw_segments![0],
              end_sample: request.input_start_sample + request.sample_count + 1,
            },
          ],
        },
        request,
      ),
    /INVALID_STT_RESULT/,
  );
});

test("local model control markers are removed from captions but retained in the raw archive", () => {
  const raw = " <|startoftranscript|>하세요[_TT_100]<|endoftext|>";
  const result = normalizeWhisperJson(
    {
      transcription: [
        { text: raw, offsets: { from: 600, to: 1200 } },
        { text: "[_TT_100]<|endoftext|>", offsets: { from: 1200, to: 1300 } },
      ],
    },
    request,
  );
  assert.deepEqual(
    result.segments.map((segment) => segment.text),
    ["하세요"],
  );
  assert.equal(result.raw_segments![0].text, raw);
  assert.equal(result.raw_segments![1].text, "[_TT_100]<|endoftext|>");
});

test("crossing token ownership excludes whisper.cpp beginning and timestamp control tokens", () => {
  const result = normalizeWhisperJson(
    {
      transcription: [
        {
          text: "이전 현재 다음",
          offsets: { from: 0, to: 1900 },
          tokens: [
            { text: "이전", offsets: { from: 0, to: 400 } },
            { text: "[_BEG_]", offsets: { from: 500, to: 600 } },
            { text: " 현재[_TT_100]", offsets: { from: 600, to: 1200 } },
            { text: "[_TT_200]", offsets: { from: 1200, to: 1300 } },
            { text: "<|endoftext|>", offsets: { from: 1300, to: 1400 } },
            { text: " 다음", offsets: { from: 1600, to: 1900 } },
          ],
        },
      ],
    },
    request,
  );
  assert.equal(result.segments[0].text, "현재");
  assert.equal(result.segments[0].start_sample, 41600);
  assert.equal(result.segments[0].end_sample, 51200);
  assert.equal(result.segments[0].needs_review, true);
  assert.equal(result.raw_segments![0].text, "이전 현재 다음");
});

test("STT rejects stale attempts and server timestamps outside owning range", () => {
  const result = normalizeWhisperJson(
    { transcription: [{ text: "현재", offsets: { from: 600, to: 900 } }] },
    request,
  );
  assert.throws(
    () => validateSttResult({ ...result, attempt_generation: 1 }, request),
    /INVALID_STT_RESULT/,
  );
  assert.throws(
    () =>
      validateSttResult(
        {
          ...result,
          segments: [{ ...result.segments[0], end_sample: 100000 }],
        },
        request,
      ),
    /INVALID_STT_RESULT/,
  );
});

test("artifact failure preserves previous model and removes partial downloads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meetive-model-test-"));
  const destination = join(directory, "model.bin");
  const expectedBytes = Buffer.from("verified model");
  const expected = {
    bytes: expectedBytes.length,
    sha256: createHash("sha256").update(expectedBytes).digest("hex"),
  };
  try {
    await writeFile(destination, "previous model");
    await assert.rejects(
      installVerifiedArtifact(
        Readable.from([Buffer.from("malformed data")]),
        destination,
        expected,
      ),
      /MODEL_CHECKSUM_MISMATCH/,
    );
    assert.equal(await readFile(destination, "utf8"), "previous model");
    assert.deepEqual(await readdir(directory), ["model.bin"]);
    await installVerifiedArtifact(
      Readable.from([expectedBytes]),
      destination,
      expected,
    );
    assert.equal(verifyFileSync(destination, expected), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("summary rejects unknown evidence, locked items, and invented fields", () => {
  assert.deepEqual(
    validateSummaryResult(summaryResult, summaryRequest),
    summaryResult,
  );
  const invalidEvidence = structuredClone(summaryResult);
  invalidEvidence.changes[0].evidence[0].revision = 1;
  assert.throws(
    () => validateSummaryResult(invalidEvidence, summaryRequest),
    /INVALID_SUMMARY_EVIDENCE/,
  );
  assert.throws(
    () =>
      validateSummaryResult(
        {
          ...summaryResult,
          changes: [{ ...summaryResult.changes[0], shell_command: "anything" }],
        },
        summaryRequest,
      ),
    /INVALID_SUMMARY_RESULT/,
  );
  const item = {
    ...summaryResult.changes[0],
    id: "item-1",
    revision: 1,
    manual_locked: true,
    needs_review: false,
    invalidated: false,
  };
  assert.throws(
    () =>
      validateSummaryResult(
        {
          ...summaryResult,
          changes: [
            { ...summaryResult.changes[0], op: "update", item_id: "item-1" },
          ],
        },
        { ...summaryRequest, items: [item] },
      ),
    /INVALID_SUMMARY_TARGET/,
  );
});

test("remote inference requires TLS except loopback development and rejects URL credentials", () => {
  assert.equal(
    inferenceUrl("https://server.example", "/v1/stt", true).href,
    "wss://server.example/v1/stt",
  );
  assert.throws(
    () => inferenceUrl("http://192.168.1.5", "/v1/stt"),
    /HTTPS_SERVER_REQUIRED/,
  );
  assert.throws(
    () => inferenceUrl("https://user:password@server.example", "/v1/stt"),
    /HTTPS_SERVER_REQUIRED/,
  );
});

test("prior source permits revising an old item but cannot ground a new output", () => {
  const item = {
    ...summaryResult.changes[0],
    id: "item-1",
    revision: 1,
    manual_locked: false,
    needs_review: true,
    invalidated: false,
    evidence: [{ segment_id: "segment-1", revision: 1 }],
  };
  const request: SummaryRequest = {
    ...summaryRequest,
    items: [item],
    prior_segments: [
      { ...summaryRequest.segments[0], revision: 1, text: "수정되기 전 원문" },
    ],
  };
  const update = {
    ...summaryResult.changes[0],
    op: "update" as const,
    client_key: undefined,
    item_id: "item-1",
  };
  assert.doesNotThrow(() =>
    validateSummaryResult({ ...summaryResult, changes: [update] }, request),
  );
  assert.throws(
    () =>
      validateSummaryResult(
        { ...summaryResult, changes: [update] },
        { ...request, prior_segments: [] },
      ),
    /MISSING_ORIGINAL_EVIDENCE/,
  );
  assert.throws(
    () =>
      validateSummaryResult(
        { ...summaryResult, changes: [{ ...update, evidence: item.evidence }] },
        request,
      ),
    /INVALID_SUMMARY_EVIDENCE/,
  );
});

test("remote STT sends authenticated metadata, exact PCM then end; validates echoed generation", async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const pcm = Buffer.alloc(request.sample_count * 2, 3);
  const received: Buffer[] = [];
  let metadata: unknown;
  wss.on("connection", (socket, upgrade) => {
    assert.equal(upgrade.headers.authorization, "Bearer test-token");
    socket.on("message", (bytes, binary) => {
      if (binary) {
        received.push(Buffer.from(bytes as Buffer));
        return;
      }
      const value = JSON.parse(bytes.toString());
      if (value.type === "start") metadata = value;
      else if (value.type === "end")
        socket.send(
          JSON.stringify({
            type: "result",
            job_id: request.job_id,
            attempt_generation: request.attempt_generation,
            segments: [
              {
                start_sample: 40000,
                end_sample: 44000,
                text: "확인",
                timing_precision_ms: 10,
              },
            ],
            raw_segments: [
              {
                start_sample: 32000,
                end_sample: 48000,
                text: "앞 문맥 확인",
                timing_precision_ms: 10,
              },
            ],
            model_info: { engine: "fixture", model: "fixture", revision: "1" },
          }),
        );
    });
  });
  try {
    const client = new RemoteTranscriber({
      serverUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "test-token",
    });
    const result = await client.transcribe(request, pcm);
    assert.deepEqual(metadata, request);
    assert.deepEqual(Buffer.concat(received), pcm);
    assert.equal(result.segments[0].text, "확인");
    assert.equal(result.raw_segments![0].text, "앞 문맥 확인");
  } finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("summary client never follows authenticated redirects or trusts response evidence", async () => {
  let redirect = false;
  const server = createServer((incoming, response) => {
    incoming.resume();
    if (redirect) {
      response.writeHead(302, {
        Location: "http://127.0.0.1:1/should-not-connect",
      });
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(summaryResult));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const client = new SummaryClient({
      serverUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "test-token",
    });
    assert.deepEqual(await client.summarize(summaryRequest), summaryResult);
    redirect = true;
    await assert.rejects(
      client.summarize(summaryRequest),
      /SUMMARY_CONNECTION_FAILED/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("summary client preserves a safe overflow code so the local queue can split its input", async () => {
  const server = createServer((incoming, response) => {
    incoming.resume();
    response.writeHead(413, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        error: {
          code: "INPUT_TOO_LARGE",
          message: "private input text must not propagate",
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const client = new SummaryClient({
      serverUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "test-token",
    });
    await assert.rejects(
      client.summarize(summaryRequest),
      (error) => error instanceof Error && error.message === "INPUT_TOO_LARGE",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
