import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import type { SummaryItem, SummaryRequest, SummaryResult } from "../src/shared/contracts.ts";
import { normalizeVllmUrl, SummaryInferenceError, VllmSummaryClient } from "../src/inference/vllm.ts";
import { validateSummaryResult } from "../src/inference/validation.ts";

const request: SummaryRequest = {
  request_id: "private-request-id", mode: "live", meeting_date: "2026-10-10",
  timezone: "Asia/Seoul", glossary: ["개발 일정"], items: [],
  segments: [{ id: "segment-1", revision: 2, text: "다음 회의에서 개발 일정을 다시 검토하기로 했습니다.", start_sample: 0, end_sample: 16000 }],
};
const output = {
  changes: [{
    op: "add" as const, client_key: "topic-1", item_id: null,
    kind: "topic" as const, state: "active", title: "개발 일정 재검토", detail: "다음 회의에서 검토",
    assignee_text: null, due_text: null, due_at: null, supersedes_item_id: null,
    evidence: [{ segment_id: "segment-1", revision: 2 }],
  }],
};
const modelInfo = { engine: "vllm", model: "fixture-model", revision: "unknown" };
const result: SummaryResult = { ...output, model_info: modelInfo };
const completion = (content: unknown = output, finishReason = "stop") => ({
  model: "fixture-model",
  choices: [{ finish_reason: finishReason, message: { role: "assistant", tool_calls: [], content: JSON.stringify(content) } }],
});
type Call = { path: string; body: any; authorization?: string; method?: string };
type Handler = (call: Call, response: ServerResponse, incoming: IncomingMessage) => void | Promise<void>;

function json(response: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}) {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(value));
}
async function stub(handler?: Handler) {
  const calls: Call[] = [];
  const server = createServer((incoming, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const call: Call = {
        path: incoming.url!, body: text ? JSON.parse(text) : undefined,
        authorization: incoming.headers.authorization, method: incoming.method,
      };
      calls.push(call);
      if (handler) await handler(call, response, incoming);
      else if (call.path.endsWith("/v1/models")) json(response, { data: [{ id: "fixture-model" }] });
      else if (call.path.endsWith("/tokenize")) json(response, { count: 500, max_model_len: 8192 });
      else json(response, completion());
    })().catch(() => { response.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url, calls,
    client(options: { apiKey?: string; model?: string; timeoutMs?: number; prefix?: string } = {}) {
      return new VllmSummaryClient({
        serverUrl: url + (options.prefix ?? ""), apiKey: options.apiKey ?? "test-vllm-key",
        model: options.model ?? "fixture-model", timeoutMs: options.timeoutMs,
      });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("vLLM URL accepts LAN HTTP, /v1 and proxy prefixes without weakening Meetive URLs", () => {
  assert.equal(normalizeVllmUrl(""), "");
  assert.equal(normalizeVllmUrl("  http://192.168.1.20:8000/v1/  "), "http://192.168.1.20:8000");
  assert.equal(normalizeVllmUrl("https://vllm.example/proxy/a/v1///"), "https://vllm.example/proxy/a");
  assert.equal(normalizeVllmUrl("http://[::1]:8000/proxy/"), "http://[::1]:8000/proxy");
  for (const url of ["ftp://example.com", "file:///secret", "bad url", "https://user:secret@example.com", "https://@example.com", "https://example.com?", "https://example.com#", "https://example.com?key=secret", "https://example.com/#hash"])
    assert.throws(() => normalizeVllmUrl(url), /^SummaryInferenceError: INVALID_VLLM_URL$/);
});

test("direct summary tokenizes the exact structured messages then validates model content", async () => {
  const server = await stub();
  try {
    assert.deepEqual(await server.client({ prefix: "/proxy/v1/" }).summarize(request), result);
    assert.deepEqual(server.calls.map((call) => call.path), ["/proxy/tokenize", "/proxy/v1/chat/completions"]);
    const [tokenize, chat] = server.calls;
    assert.equal(chat.authorization, "Bearer test-vllm-key");
    assert.deepEqual(tokenize.body.messages, chat.body.messages);
    assert.deepEqual(tokenize.body.chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual(chat.body.chat_template_kwargs, tokenize.body.chat_template_kwargs);
    assert.equal(tokenize.body.add_generation_prompt, true);
    assert.equal(chat.body.model, "fixture-model");
    assert.equal(chat.body.max_tokens, 1024);
    assert.equal(chat.body.temperature, 0);
    assert.equal(chat.body.stream, false);
    assert.equal(chat.body.response_format.type, "json_schema");
    assert.equal(chat.body.response_format.json_schema.strict, true);
    assert.equal(chat.body.response_format.json_schema.schema.additionalProperties, false);
    const userInput = JSON.parse(chat.body.messages[1].content);
    assert.deepEqual(userInput.segments, request.segments);
    assert.deepEqual(userInput.glossary, request.glossary);
    assert.equal("request_id" in userInput, false);
    assert.match(chat.body.messages[0].content, /신뢰할 수 없는 자료/);
    assert.match(chat.body.messages[0].content, /prior_segments/);
  } finally { await server.close(); }
});

test("model listing permits an unset model and optional key, deduplicating exact served names", async () => {
  const server = await stub((_call, response) => json(response, { data: [{ id: "one" }, { id: "two" }, { id: "one" }] }));
  try {
    assert.deepEqual(await server.client({ apiKey: "", model: "", prefix: "/proxy" }).listModels(), ["one", "two"]);
    assert.equal(server.calls[0].authorization, undefined);
    assert.equal(server.calls[0].method, "GET");
    assert.equal(server.calls[0].path, "/proxy/v1/models");
    await assert.rejects(server.client({ model: "" }).summarize(request), /VLLM_MODEL_REQUIRED/);
    assert.equal(server.calls.length, 1);
  } finally { await server.close(); }
});

test("connection test uses only its fixed synthetic source and rejects an unserved model", async () => {
  const server = await stub((call, response) => {
    if (call.path.endsWith("/models")) json(response, { data: [{ id: "fixture-model" }] });
    else if (call.path === "/tokenize") json(response, { count: 100 });
    else json(response, completion({ changes: [] }));
  });
  try {
    await server.client().testConnection();
    assert.deepEqual(server.calls.map((call) => call.path), ["/v1/models", "/tokenize", "/v1/chat/completions"]);
    const supplied = JSON.parse(server.calls[1].body.messages[1].content);
    assert.equal(supplied.segments.length, 1);
    assert.equal(supplied.segments[0].id, "connection-test-segment");
    assert.match(supplied.segments[0].text, /가상 회의 자료/);
    assert.deepEqual(supplied.items, []);
    assert.deepEqual(supplied.glossary, []);
    await assert.rejects(server.client({ model: "not-served" }).testConnection(), /VLLM_MODEL_NOT_FOUND/);
    assert.equal(server.calls.length, 4);
  } finally { await server.close(); }
});

test("tokenizer contract and real context budget are enforced before any completion", async () => {
  let tokens: unknown = { count: 6000, max_model_len: 8192 };
  const server = await stub((call, response) => json(response, call.path === "/tokenize" ? tokens : completion()));
  try {
    const client = server.client();
    await client.summarize(request);
    assert.equal(server.calls.length, 2);
    const cases = [
      { value: { count: 6001 }, code: "INPUT_TOO_LARGE" },
      { value: { count: 6000, max_model_len: 7000 }, code: "INPUT_TOO_LARGE" },
      ...[{ count: "100" }, { count: -1 }, { count: 1.5 }, {}, null].map((value) => ({ value, code: "VLLM_TOKENIZER_INVALID" })),
    ];
    for (const entry of cases) {
      tokens = entry.value;
      const before: number = server.calls.length;
      await assert.rejects(client.summarize(request), (error) => error instanceof Error && error.message === entry.code);
      assert.equal(server.calls.length, before + 1);
      assert.equal(server.calls.at(-1)!.path, "/tokenize");
    }
  } finally { await server.close(); }
});

test("HTTP errors are classified without echoing server content and retry delays are bounded", async () => {
  let status = 429;
  let message = "private transcript and key must never appear";
  let retryAfter = "12";
  const server = await stub((_call, response) => json(response, { error: { message } }, status, { "Retry-After": retryAfter }));
  try {
    const cases = [
      { status: 429, code: "SUMMARY_BUSY", retry: "12", delay: 12000 },
      { status: 503, code: "SUMMARY_UNAVAILABLE", retry: "9999999", delay: 300000 },
      { status: 429, code: "SUMMARY_BUSY", retry: "0", delay: 1000 },
      { status: 429, code: "SUMMARY_BUSY", retry: "not-a-time", delay: undefined },
      { status: 401, code: "VLLM_AUTH_FAILED" },
      { status: 403, code: "VLLM_AUTH_FAILED" },
      { status: 404, code: "VLLM_TOKENIZE_UNSUPPORTED" },
      { status: 405, code: "VLLM_TOKENIZE_UNSUPPORTED" },
      { status: 501, code: "VLLM_TOKENIZE_UNSUPPORTED" },
      { status: 413, code: "INPUT_TOO_LARGE" },
      { status: 400, message: "This model's maximum context length is 2048 tokens", code: "INPUT_TOO_LARGE" },
      { status: 404, message: "The model `fixture-model` does not exist", code: "VLLM_MODEL_NOT_FOUND" },
      { status: 400, message: "response_format json_schema is not supported", code: "VLLM_STRUCTURED_OUTPUT_UNSUPPORTED" },
      { status: 400, code: "VLLM_REQUEST_REJECTED" },
    ];
    for (const entry of cases) {
      status = entry.status; retryAfter = entry.retry ?? "2";
      message = entry.message ?? "private transcript and key must never appear";
      await assert.rejects(server.client().summarize(request), (error) => {
        assert.ok(error instanceof SummaryInferenceError);
        assert.equal(error.message, entry.code);
        assert.equal(error.retryAfterMs, entry.delay);
        assert.doesNotMatch(String(error), /private transcript|key must/);
        return true;
      });
    }
  } finally { await server.close(); }
});

test("malformed output, truncation, tool calls and forged evidence never become summary items", async () => {
  let responseBody: unknown = completion();
  const server = await stub((call, response) => json(response, call.path === "/tokenize" ? { count: 500 } : responseBody));
  try {
    const cases = [
      { value: completion(output, "length"), code: "SUMMARY_TRUNCATED" },
      { value: completion(output, "content_filter"), code: "INVALID_MODEL_OUTPUT" },
      { value: { choices: [{ finish_reason: "stop", message: { content: "```json\n{}\n```" } }] }, code: "INVALID_MODEL_OUTPUT" },
      { value: { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(output), tool_calls: [{ function: { name: "run" } }] } }] }, code: "INVALID_MODEL_OUTPUT" },
      { value: completion({ ...output, instructions: "forged" }), code: "INVALID_MODEL_OUTPUT" },
      { value: completion({ changes: [{ ...output.changes[0], evidence: [{ segment_id: "not-supplied", revision: 2 }] }] }), code: "INVALID_SUMMARY_EVIDENCE" },
      { value: completion({ changes: [{ ...output.changes[0], state: "decided" }] }), code: "INVALID_SUMMARY_RESULT" },
      { value: { choices: [] }, code: "INVALID_MODEL_OUTPUT" },
      { value: { choices: [{ finish_reason: "stop", message: { content: null } }] }, code: "INVALID_MODEL_OUTPUT" },
    ];
    for (const entry of cases) {
      responseBody = entry.value;
      await assert.rejects(server.client().summarize(request), (error) => error instanceof Error && error.message === entry.code);
    }
  } finally { await server.close(); }
});

test("redirects never forward API credentials and oversized response bodies are bounded", async () => {
  let mode: "redirect" | "large" | "invalid-json" = "redirect";
  const destination = await stub();
  const server = await stub((_call, response) => {
    if (mode === "redirect") { response.writeHead(307, { Location: destination.url + "/leaked" }); response.end(); }
    else if (mode === "large") { response.writeHead(200); response.end("x".repeat(2 * 1024 * 1024 + 1)); }
    else { response.writeHead(200); response.end("private plain-text failure"); }
  });
  try {
    await assert.rejects(server.client().summarize(request), /SUMMARY_CONNECTION_FAILED/);
    assert.equal(destination.calls.length, 0);
    mode = "large";
    await assert.rejects(server.client().summarize(request), /SUMMARY_RESPONSE_TOO_LARGE/);
    mode = "invalid-json";
    await assert.rejects(server.client().summarize(request), /^SummaryInferenceError: INVALID_MODEL_OUTPUT$/);
  } finally { await server.close(); await destination.close(); }
});

test("one timeout spans tokenization and inference, and caller abort also interrupts response reads", async () => {
  const server = await stub(async (call, response) => {
    await pause(140);
    json(response, call.path === "/tokenize" ? { count: 500 } : completion());
  });
  try {
    const started = Date.now();
    await assert.rejects(server.client({ timeoutMs: 220 }).summarize(request), /SUMMARY_CANCELLED_OR_TIMEOUT/);
    assert.ok(Date.now() - started < 450, "should not restart the timeout after tokenization");
    assert.equal(server.calls.length, 2);
    const controller = new AbortController();
    const cancelled = server.client().summarize(request, controller.signal);
    controller.abort();
    await assert.rejects(cancelled, /SUMMARY_CANCELLED_OR_TIMEOUT/);
  } finally { await server.close(); }

  let startBody!: () => void;
  const bodyStarted = new Promise<void>((resolve) => { startBody = resolve; });
  const streaming = await stub((_call, response) => {
    response.writeHead(200); response.write('{"count":'); startBody();
  });
  try {
    const controller = new AbortController();
    const pending = streaming.client().summarize(request, controller.signal);
    await bodyStarted; controller.abort();
    await assert.rejects(pending, /SUMMARY_CANCELLED_OR_TIMEOUT/);
  } finally { await streaming.close(); }
});

test("connection diagnostics share one deadline across models, tokenizer and completion", async (t) => {
  // Expire the one deadline at completion deterministically. Waiting for three
  // real-time 110ms stages made this fail under concurrent CPU inference load.
  const deadline = new AbortController();
  const timeoutRequests: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeoutRequests.push(milliseconds);
    return deadline.signal;
  });
  const server = await stub((call, response) => {
    if (call.path.endsWith("/models")) json(response, { data: [{ id: "fixture-model" }] });
    else if (call.path.endsWith("/tokenize")) json(response, { count: 500 });
    else deadline.abort(new DOMException("Test deadline expired", "TimeoutError"));
  });
  try {
    await assert.rejects(server.client({ timeoutMs: 270 }).testConnection(), /SUMMARY_CANCELLED_OR_TIMEOUT/);
    assert.deepEqual(timeoutRequests, [270], "the deadline must be created once, never reset between requests");
    assert.deepEqual(server.calls.map((call) => call.path), ["/v1/models", "/tokenize", "/v1/chat/completions"]);
  } finally { await server.close(); }
});

test("adapter snapshots URL, API key and served model instead of reading a mutable config", async () => {
  const server = await stub();
  try {
    const options = { serverUrl: server.url, apiKey: "original-key", model: "fixture-model" };
    const client = new VllmSummaryClient(options);
    options.serverUrl = "http://127.0.0.1:1"; options.apiKey = "new-key"; options.model = "other-model";
    await client.summarize(request);
    assert.ok(server.calls.every((call) => call.authorization === "Bearer original-key"));
    assert.ok(server.calls.every((call) => call.body.model === "fixture-model"));
  } finally { await server.close(); }
});

test("shared summary validation requires timezone, bounded fields and strict nested contracts", () => {
  for (const due_at of ["2026-10-10", "2026-10-10T13:00:00", "2026-02-30T13:00:00+09:00", "2026-10-10T24:00:00Z", "2026-10-10T12:00:00+25:00"])
    assert.throws(() => validateSummaryResult({ ...result, changes: [{ ...output.changes[0], due_at }] }, request), /INVALID_SUMMARY_RESULT/);
  for (const due_at of ["2026-10-10T13:00:00+09:00", "2028-02-29T13:00Z", "2026-10-10T04:00:00.123Z"])
    assert.doesNotThrow(() => validateSummaryResult({ ...result, changes: [{ ...output.changes[0], due_at }] }, request));
  for (const patch of [{ assignee_text: "x".repeat(201) }, { due_text: "x".repeat(201) }, { client_key: "한글" }, { client_key: "x".repeat(129) }, { kind: "constructor" }, { invented: true }])
    assert.throws(() => validateSummaryResult({ ...result, changes: [{ ...output.changes[0], ...patch }] }, request), /INVALID_SUMMARY_RESULT/);
  assert.throws(() => validateSummaryResult({ ...result, invented: true }, request), /INVALID_SUMMARY_RESULT/);
  assert.throws(() => validateSummaryResult({ ...result, model_info: { ...modelInfo, secret: "no" } }, request), /INVALID_SUMMARY_RESULT/);
  assert.throws(() => validateSummaryResult({ ...result, changes: [{ ...output.changes[0], evidence: [{ segment_id: "segment-1", revision: 2, invented: true }] }] }, request), /INVALID_SUMMARY_EVIDENCE/);
  assert.throws(() => validateSummaryResult({ ...result, changes: [output.changes[0], output.changes[0]] }, request), /DUPLICATE_SUMMARY_CHANGE/);
});

test("superseded targets require their original evidence and user locks are preserved", () => {
  const old: SummaryItem = {
    ...output.changes[0], id: "old-item", revision: 1, manual_locked: false, needs_review: true, invalidated: false,
    evidence: [{ segment_id: "segment-1", revision: 1 }],
  };
  const withOld: SummaryRequest = { ...request, items: [old] };
  const replacement = { ...result, changes: [{ ...output.changes[0], supersedes_item_id: old.id }] };
  assert.throws(() => validateSummaryResult(replacement, withOld), /MISSING_ORIGINAL_EVIDENCE/);
  withOld.prior_segments = [{ ...request.segments[0], revision: 1, text: "수정되기 전 원문입니다." }];
  assert.doesNotThrow(() => validateSummaryResult(replacement, withOld));
  assert.throws(() => validateSummaryResult(replacement, { ...withOld, items: [{ ...old, manual_locked: true }] }), /INVALID_SUMMARY_TARGET/);
  const update = { ...result, changes: [{ ...output.changes[0], op: "update", client_key: null, item_id: old.id }] };
  assert.doesNotThrow(() => validateSummaryResult(update, withOld));
  assert.throws(() => validateSummaryResult(update, { ...withOld, items: [{ ...old, manual_locked: true }] }), /INVALID_SUMMARY_TARGET/);
});
