import type { SummaryRequest, SummaryResult } from "../shared/contracts.ts";
import { SUMMARY_OUTPUT_SCHEMA, summaryMessages } from "./summary-prompt.ts";
import { validateSummaryResult } from "./validation.ts";

export interface VllmConfig {
  serverUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export class SummaryInferenceError extends Error {
  readonly retryAfterMs?: number;
  constructor(code: string, retryAfterMs?: number) {
    super(code);
    this.name = "SummaryInferenceError";
    this.retryAfterMs = retryAfterMs;
  }
}

const RESPONSE_LIMIT = 2 * 1024 * 1024;
const INPUT_TOKEN_LIMIT = 6000;
const OUTPUT_TOKEN_LIMIT = 1024;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The service root owns /tokenize; /v1 is accepted as a UI convenience. */
export function normalizeVllmUrl(value: string): string {
  if (typeof value !== "string") throw new SummaryInferenceError("INVALID_VLLM_URL");
  const input = value.trim();
  if (!input) return "";
  let url: URL;
  try { url = new URL(input); }
  catch { throw new SummaryInferenceError("INVALID_VLLM_URL"); }
  if (
    !["http:", "https:"].includes(url.protocol) || !url.hostname ||
    url.username || url.password || url.search || url.hash ||
    input.includes("?") || input.includes("#") ||
    /^https?:\/\/[^/\\]*@/i.test(input)
  ) throw new SummaryInferenceError("INVALID_VLLM_URL");
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return url.href.replace(/\/+$/, "");
}

function retryDelay(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.min(300000, Math.max(1000, delay)) : undefined;
}

function httpError(status: number, path: string, body: unknown, retryAfter: string | null): SummaryInferenceError {
  if (status === 401 || status === 403) return new SummaryInferenceError("VLLM_AUTH_FAILED");
  if (status === 429) return new SummaryInferenceError("SUMMARY_BUSY", retryDelay(retryAfter));
  if (path === "/tokenize" && status === 501) return new SummaryInferenceError("VLLM_TOKENIZE_UNSUPPORTED");
  if (status >= 500) return new SummaryInferenceError("SUMMARY_UNAVAILABLE", retryDelay(retryAfter));
  if (status === 413) return new SummaryInferenceError("INPUT_TOO_LARGE");
  // Inspect known error descriptions solely to classify them. Never propagate
  // backend text: validation errors can echo a prompt or an API credential.
  const error = record(body) && record(body.error) ? body.error : body;
  const description = record(error)
    ? [error.code, error.type, error.message].filter((part) => typeof part === "string").join(" ")
    : "";
  if (/context[_ ]length[_ ]exceeded|maximum context length|max(?:imum)?[_ ]model[_ ]len|too many (?:input )?tokens|prompt (?:is )?too long|input.{0,30}(?:token|length).{0,30}(?:exceed|long)|(?:token|length).{0,30}limit.{0,30}exceed/i.test(description))
    return new SummaryInferenceError("INPUT_TOO_LARGE");
  if (/model.{0,80}(?:not found|does not exist|not served|not available)|(?:unknown|invalid|unrecognized) model|model_not_found/i.test(description))
    return new SummaryInferenceError("VLLM_MODEL_NOT_FOUND");
  if (path === "/tokenize" && [404, 405, 501].includes(status))
    return new SummaryInferenceError("VLLM_TOKENIZE_UNSUPPORTED");
  if (/structured[_ ]output|json[_ ]schema|response[_ ]format|guided[_ ]json/i.test(description))
    return new SummaryInferenceError("VLLM_STRUCTURED_OUTPUT_UNSUPPORTED");
  if (status === 404 || status === 405) return new SummaryInferenceError("VLLM_ENDPOINT_NOT_FOUND");
  return new SummaryInferenceError("VLLM_REQUEST_REJECTED");
}

export class VllmSummaryClient {
  private readonly options: VllmConfig;
  constructor(options: VllmConfig) {
    const serverUrl = normalizeVllmUrl(options.serverUrl);
    if (!serverUrl) throw new SummaryInferenceError("VLLM_URL_REQUIRED");
    if (typeof options.apiKey !== "string" || /[\r\n]/.test(options.apiKey))
      throw new SummaryInferenceError("VLLM_API_KEY_INVALID");
    // A model is required for inference, but listing can populate an unset selection.
    if (typeof options.model !== "string" || options.model.trim().length > 512 || /[\r\n]/.test(options.model))
      throw new SummaryInferenceError("VLLM_MODEL_REQUIRED");
    this.options = {
      serverUrl, apiKey: options.apiKey.trim(), model: options.model.trim(),
      timeoutMs: Number.isSafeInteger(options.timeoutMs) && options.timeoutMs! > 0
        ? options.timeoutMs : 120000,
    };
  }

  private deadline(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.options.timeoutMs!);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async request(path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
    try {
      const response = await fetch(`${this.options.serverUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal, redirect: "error",
      });
      if (!response.body) {
        if (!response.ok) throw httpError(response.status, path, undefined, response.headers.get("retry-after"));
        throw new SummaryInferenceError("INVALID_MODEL_OUTPUT");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > RESPONSE_LIMIT) throw new SummaryInferenceError("SUMMARY_RESPONSE_TOO_LARGE");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => undefined); }
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch {
        if (!response.ok) throw httpError(response.status, path, undefined, response.headers.get("retry-after"));
        throw new SummaryInferenceError("INVALID_MODEL_OUTPUT");
      }
      if (!response.ok) throw httpError(response.status, path, parsed, response.headers.get("retry-after"));
      return parsed;
    } catch (error) {
      if (error instanceof SummaryInferenceError) throw error;
      throw new SummaryInferenceError(signal.aborted ? "SUMMARY_CANCELLED_OR_TIMEOUT" : "SUMMARY_CONNECTION_FAILED");
    }
  }

  private async models(signal: AbortSignal): Promise<string[]> {
    const result = await this.request("/v1/models", signal);
    if (!record(result) || !Array.isArray(result.data) || result.data.length > 1000)
      throw new SummaryInferenceError("VLLM_INVALID_MODELS");
    const models: string[] = [];
    for (const model of result.data) {
      if (!record(model) || typeof model.id !== "string" || !model.id.trim() ||
          model.id.length > 512 || /[\r\n]/.test(model.id))
        throw new SummaryInferenceError("VLLM_INVALID_MODELS");
      models.push(model.id);
    }
    return [...new Set(models)];
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return this.models(this.deadline(signal));
  }

  private async runSummary(request: SummaryRequest, signal: AbortSignal): Promise<SummaryResult> {
    if (!this.options.model) throw new SummaryInferenceError("VLLM_MODEL_REQUIRED");
    const messages = summaryMessages(request);
    const common = { model: this.options.model, messages, chat_template_kwargs: { enable_thinking: false } };
    const tokens = await this.request("/tokenize", signal, { ...common, add_generation_prompt: true });
    if (!record(tokens) || !Number.isSafeInteger(tokens.count) || (tokens.count as number) < 0)
      throw new SummaryInferenceError("VLLM_TOKENIZER_INVALID");
    if ((tokens.count as number) > INPUT_TOKEN_LIMIT ||
        (Number.isSafeInteger(tokens.max_model_len) && (tokens.max_model_len as number) > 0 &&
         (tokens.count as number) + OUTPUT_TOKEN_LIMIT > (tokens.max_model_len as number)))
      throw new SummaryInferenceError("INPUT_TOO_LARGE");
    const completion = await this.request("/v1/chat/completions", signal, {
      ...common, temperature: 0, max_tokens: OUTPUT_TOKEN_LIMIT, stream: false,
      response_format: {
        type: "json_schema",
        json_schema: { name: "meeting_changes", strict: true, schema: SUMMARY_OUTPUT_SCHEMA },
      },
    });
    if (!record(completion) || !Array.isArray(completion.choices) || completion.choices.length !== 1 ||
        !record(completion.choices[0])) throw new SummaryInferenceError("INVALID_MODEL_OUTPUT");
    const choice = completion.choices[0];
    if (choice.finish_reason === "length") throw new SummaryInferenceError("SUMMARY_TRUNCATED");
    if (choice.finish_reason !== "stop" || !record(choice.message) ||
        typeof choice.message.content !== "string" ||
        (choice.message.tool_calls != null && (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.length > 0)) ||
        choice.message.function_call != null || choice.message.refusal != null)
      throw new SummaryInferenceError("INVALID_MODEL_OUTPUT");
    let output: unknown;
    try { output = JSON.parse(choice.message.content); }
    catch { throw new SummaryInferenceError("INVALID_MODEL_OUTPUT"); }
    if (!record(output) || Object.keys(output).some((key) => key !== "changes"))
      throw new SummaryInferenceError("INVALID_MODEL_OUTPUT");
    return validateSummaryResult({
      ...output,
      model_info: { engine: "vllm", model: this.options.model, revision: "unknown" },
    }, request);
  }

  async summarize(request: SummaryRequest, signal?: AbortSignal): Promise<SummaryResult> {
    return this.runSummary(request, this.deadline(signal));
  }

  async testConnection(signal?: AbortSignal): Promise<void> {
    const deadline = this.deadline(signal);
    if (!this.options.model) throw new SummaryInferenceError("VLLM_MODEL_REQUIRED");
    if (!(await this.models(deadline)).includes(this.options.model))
      throw new SummaryInferenceError("VLLM_MODEL_NOT_FOUND");
    // Only a fixed synthetic example leaves the PC during this diagnostic.
    await this.runSummary({
      request_id: "connection-test", mode: "live", meeting_date: "2026-01-01",
      timezone: "Asia/Seoul", glossary: [], items: [], prior_segments: [],
      segments: [{ id: "connection-test-segment", revision: 1,
        text: "이 문장은 연결 확인을 위한 가상 회의 자료입니다. 다음 회의에서 다시 검토하기로 했습니다.",
        start_sample: 0, end_sample: 16000 }],
    }, deadline);
  }
}
