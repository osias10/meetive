import assert from "node:assert/strict";
import test from "node:test";
import { normalizeWhisperJson } from "../src/inference/local.ts";
import type { SttRequest } from "../src/shared/contracts.ts";

const request: SttRequest = {
  type: "start",
  job_id: "boundary",
  attempt_generation: 1,
  stream_id: "recording",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 160000,
  owned_start_sample: 176000,
  owned_end_sample: 192000,
  sample_count: 48000,
  language: "ko",
  glossary: [],
};
const token = (text: string, from: number, to: number) => ({
  text,
  offsets: { from, to },
});
function normalize(text: string, tokens: unknown[], from = 0, to = 2900) {
  return normalizeWhisperJson(
    { transcription: [{ text, offsets: { from, to }, tokens }] },
    request,
  );
}
function assertOwned(result: ReturnType<typeof normalizeWhisperJson>) {
  for (const segment of result.segments) {
    assert.ok(segment.start_sample >= request.owned_start_sample);
    assert.ok(segment.end_sample <= request.owned_end_sample);
    assert.ok(segment.end_sample > segment.start_sample);
    assert.equal(segment.needs_review, true);
    assert.equal(segment.timing_precision_ms, 1000);
  }
}

test("boundary speech survives real overlap even when no token midpoint belongs to the job", () => {
  const result = normalize("앞 경계 다음", [
    token("앞", 0, 400),
    token(" 경계", 400, 1500),
    token(" 다음", 2300, 2900),
  ]);
  assert.deepEqual(
    result.segments.map((part) => part.text),
    ["경계"],
  );
  assert.equal(result.raw_segments![0].text, "앞 경계 다음");
  assertOwned(result);
});

test("ownership retains a complete Korean word spanning several subword tokens", () => {
  const result = normalize("앞 삼성전자입니다 다음", [
    token("앞", 0, 200),
    token(" 삼", 400, 700),
    token("성", 700, 900),
    token("전자", 900, 1400),
    token("입니다", 1400, 2100),
    token(" 다음", 2500, 2900),
  ]);
  assert.equal(result.segments[0].text, "삼성전자입니다");
  assertOwned(result);
});

test("unreliable token timestamps retain the original overlapping phrase for review", () => {
  const variants = [
    [token("경계", 0, 0), token(" 발언", 0, 0)],
    [token("경계", 800, 1200), { text: " 발언" }],
    [token("경계", 1200, 1800), token(" 발언", 700, 1000)],
    [token("경계", -10, 800), token(" 발언", 900, 1700)],
    [token("경계", 800, 1400), token(" 발언", 1400, 9000)],
    [null, token("경계 발언", 800, 1800)],
    [token("경계", 0, 500)],
  ];
  for (const tokens of variants) {
    const result = normalize("경계 발언", tokens);
    assert.equal(result.segments[0].text, "경계 발언");
    assert.equal(result.raw_segments![0].text, "경계 발언");
    assertOwned(result);
  }
});

test("split UTF-8 Korean token fragments cannot replace the valid full phrase", () => {
  const result = normalize("삼성전자 회의", [
    token("\ufffd", 0, 1000),
    token("\ufffd성전자", 1000, 1800),
    token(" 회의", 2300, 2900),
  ]);
  assert.equal(result.segments[0].text, "삼성전자 회의");
  assert.ok(!result.segments[0].text.includes("\ufffd"));
  assertOwned(result);
});

test("reliable context with no overlap is excluded and keeps its original output", () => {
  const result = normalize("이전 다음", [
    token("이전", 0, 900),
    token(" 다음", 2100, 2900),
  ]);
  assert.equal(result.segments.length, 0);
  assert.equal(result.raw_segments![0].text, "이전 다음");
  const outside = normalizeWhisperJson(
    {
      transcription: [
        { text: "앞 문맥", offsets: { from: 0, to: 900 }, tokens: [null] },
        { text: "뒤 문맥", offsets: { from: 2100, to: 2900 }, tokens: [] },
      ],
    },
    request,
  );
  assert.equal(outside.segments.length, 0);
  assert.equal(outside.raw_segments!.length, 2);
});

test("genuine repeated statements and common closing phrases are retained", () => {
  const result = normalizeWhisperJson(
    {
      transcription: [
        token("감사합니다", 1000, 1250),
        token("감사합니다", 1250, 1500),
        token("끝", 1500, 1900),
      ],
    },
    request,
  );
  assert.deepEqual(
    result.segments.map((part) => part.text),
    ["감사합니다", "감사합니다", "끝"],
  );
  const repeated = normalize("앞 네 네 다음", [
    token("앞", 0, 500),
    token(" 네", 1000, 1300),
    token(" 네", 1300, 1600),
    token(" 다음", 2200, 2900),
  ]);
  assert.equal(repeated.segments[0].text, "네 네");
  assertOwned(repeated);
});

test("crossing context-only control tokens do not become spoken content", () => {
  const result = normalize("이전 현재 다음", [
    token("이전", 0, 900),
    { text: "[_BEG_]" },
    token(" 현재", 1100, 1500),
    { text: "<|endoftext|>" },
    token(" 다음", 2100, 2900),
  ]);
  assert.equal(result.segments[0].text, "현재");
  assertOwned(result);
});

test("sub-sample token timing cannot erase a valid overlapping phrase", () => {
  const result = normalize("발언", [token("발언", 1000.01, 1000.02)]);
  assert.equal(result.segments[0].text, "발언");
  assertOwned(result);
});
