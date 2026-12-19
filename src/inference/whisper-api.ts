import type { SttRequest, SttResult, SttSegment } from "../shared/contracts.ts";
import { hasSpeechEnergy, wavHeader } from "../core/audio.ts";
import { normalizeWhisperUrl as normalizeSharedWhisperUrl } from "../shared/whisper-url.ts";
import { validateSttRequest, validateSttResult } from "./validation.ts";

/** OpenAI-compatible `/v1/audio/transcriptions` client (OpenAI, speaches, vLLM, whisper.cpp server). */
export interface WhisperApiConfig {
  serverUrl: string;
  /** Optional; many self-hosted servers have no authentication. */
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export const DEFAULT_WHISPER_MODEL = "whisper-1";
export const WHISPER_TRANSCRIPTIONS_PATH = "/v1/audio/transcriptions";
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const PROMPT_WORD_LIMIT = 200;
const PROMPT_CHAR_LIMIT = 800;
// Segment timestamps are model estimates; their 20 ms resolution says nothing
// about alignment accuracy. Match the local whisper.cpp segment semantics.
const SEGMENT_TIMING_PRECISION_MS = 1000;

export class WhisperApiError extends Error {
  readonly retryAfterMs?: number;
  constructor(code: string, retryAfterMs?: number) {
    super(code);
    this.name = "WhisperApiError";
    this.retryAfterMs = retryAfterMs;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** URL policy lives in one shared module so main, worker and the settings UI agree. */
export function normalizeWhisperUrl(value: string): string {
  try {
    return normalizeSharedWhisperUrl(value);
  } catch {
    throw new WhisperApiError("INVALID_WHISPER_URL");
  }
}

export function whisperTranscriptionsUrl(serverUrl: string): string {
  const base = normalizeWhisperUrl(serverUrl);
  if (!base) throw new WhisperApiError("WHISPER_URL_REQUIRED");
  return `${base}${WHISPER_TRANSCRIPTIONS_PATH}`;
}

export function normalizeWhisperModel(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new WhisperApiError("INVALID_WHISPER_MODEL");
  return value.trim() || DEFAULT_WHISPER_MODEL;
}

/** Whole glossary terms only, bounded so the prompt stays within Whisper's prompt window. */
export function whisperPrompt(glossary: readonly string[]): string {
  const terms: string[] = [];
  let words = 0;
  let length = 0;
  for (const raw of glossary) {
    const term = raw.replace(/\s+/g, " ").trim();
    if (!term) continue;
    const termWords = term.split(" ").length;
    const nextLength = length + (terms.length ? 2 : 0) + term.length;
    if (words + termWords > PROMPT_WORD_LIMIT || nextLength > PROMPT_CHAR_LIMIT)
      break;
    terms.push(term);
    words += termWords;
    length = nextLength;
  }
  return terms.join(", ");
}

export function pcmToWavBuffer(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!pcm.byteLength || pcm.byteLength % 2 !== 0) throw new Error("INVALID_PCM");
  const wav = new Uint8Array(44 + pcm.byteLength);
  wav.set(wavHeader(pcm.byteLength / 2));
  wav.set(pcm, 44);
  return wav;
}

export function buildTranscriptionForm(
  wav: Uint8Array<ArrayBuffer>,
  model: string,
  prompt: string,
  format: "verbose_json" | "json" = "verbose_json",
): FormData {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
  form.append("model", model);
  form.append("language", "ko");
  form.append("response_format", format);
  if (format === "verbose_json")
    form.append("timestamp_granularities[]", "segment");
  form.append("temperature", "0");
  if (prompt) form.append("prompt", prompt);
  return form;
}

function retryDelay(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(delay)
    ? Math.min(300000, Math.max(1000, delay))
    : undefined;
}

/**
 * Codes containing CONNECTION/TIMEOUT/BUSY/UNAVAILABLE are retried by the
 * worker indefinitely; everything else counts toward the unit's attempt limit.
 * Backend text is inspected only to classify; it is never propagated.
 */
export function whisperHttpError(
  status: number,
  body: unknown,
  retryAfter: string | null = null,
): WhisperApiError {
  const error = record(body) && record(body.error) ? body.error : body;
  const description = record(error)
    ? [error.code, error.type, error.message, error.detail]
        .filter((part) => typeof part === "string")
        .join(" ")
    : typeof error === "string"
      ? error.slice(0, 2000)
      : "";
  if (status === 401 || status === 403)
    return new WhisperApiError("WHISPER_API_AUTH_FAILED");
  if (/insufficient_quota|billing|quota exceeded/i.test(description))
    return new WhisperApiError("WHISPER_API_QUOTA_EXCEEDED");
  if (status === 429)
    return new WhisperApiError("WHISPER_API_BUSY", retryDelay(retryAfter));
  if (status === 408) return new WhisperApiError("WHISPER_API_TIMEOUT");
  if (status === 413) return new WhisperApiError("WHISPER_API_INPUT_TOO_LARGE");
  if (status >= 500)
    return new WhisperApiError(
      "WHISPER_API_UNAVAILABLE",
      retryDelay(retryAfter),
    );
  if (
    /model.{0,80}(?:not found|does not exist|not served|not available|not installed)|(?:unknown|invalid|unrecognized|unsupported) model|model_not_found/i.test(
      description,
    )
  )
    return new WhisperApiError("WHISPER_API_MODEL_NOT_FOUND");
  if (status === 404 || status === 405)
    return new WhisperApiError("WHISPER_API_ENDPOINT_NOT_FOUND");
  if (
    (status === 400 || status === 422) &&
    /response_format|verbose_json|timestamp_granularit/i.test(description)
  )
    return new WhisperApiError("WHISPER_API_FORMAT_UNSUPPORTED");
  if (status >= 300 && status < 400)
    return new WhisperApiError("WHISPER_API_REDIRECT_REJECTED");
  return new WhisperApiError("WHISPER_API_REQUEST_REJECTED");
}

function seconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * verbose_json `segments[].start/end` are seconds relative to the uploaded WAV.
 * Ownership rules mirror the local transcriber: overlap with the owned range is
 * kept (clamped, flagged when it crosses a boundary); context-only speech is dropped.
 * Plain `json` (`{text}` only) becomes one segment spanning the owned range.
 */
export function mapWhisperResponse(
  value: unknown,
  request: SttRequest,
  model: string,
): SttResult {
  if (!record(value)) throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  const inputStart = request.input_start_sample;
  const inputEnd = request.input_start_sample + request.sample_count;
  const segments: SttSegment[] = [];
  const rawSegments: SttSegment[] = [];
  const list = value.segments;
  if (list !== undefined && list !== null && !Array.isArray(list))
    throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  if (value.text !== undefined && typeof value.text !== "string")
    throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  const fullText = typeof value.text === "string" ? value.text : undefined;
  if (Array.isArray(list) && list.length > 2000)
    throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  if (Array.isArray(list) && list.length) {
    for (const part of list) {
      if (!record(part) || typeof part.text !== "string")
        throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
      const begin = seconds(part.start);
      const finish = seconds(part.end);
      if (begin === undefined || finish === undefined)
        throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
      const text = part.text.trim();
      if (part.text.length > 20000)
        throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
      if (!text) continue;
      const from = inputStart + Math.round(begin * 16000);
      const to = inputStart + Math.round(Math.max(begin, finish) * 16000);
      const rawStart = Math.max(inputStart, Math.min(from, inputEnd));
      const rawEnd = Math.min(inputEnd, to);
      const crossing =
        from < request.owned_start_sample || to > request.owned_end_sample;
      if (rawEnd > rawStart)
        rawSegments.push({
          start_sample: rawStart,
          end_sample: rawEnd,
          text: part.text,
          timing_precision_ms: SEGMENT_TIMING_PRECISION_MS,
          ...(crossing ? { needs_review: true } : {}),
        });
      if (to <= request.owned_start_sample || from >= request.owned_end_sample)
        continue;
      const start = Math.max(from, request.owned_start_sample);
      const end = Math.min(to, request.owned_end_sample);
      if (end > start)
        segments.push({
          start_sample: start,
          end_sample: end,
          text,
          timing_precision_ms: SEGMENT_TIMING_PRECISION_MS,
          ...(crossing ? { needs_review: true } : {}),
        });
    }
  } else if (fullText !== undefined) {
    const text = fullText.trim();
    if (text.length > 20000)
      throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
    if (text) {
      const ownedMs = Math.round(
        (request.owned_end_sample - request.owned_start_sample) / 16,
      );
      // No timestamps: the text may include the context margins, so timing is unit-level.
      segments.push({
        start_sample: request.owned_start_sample,
        end_sample: request.owned_end_sample,
        text,
        timing_precision_ms: Math.max(SEGMENT_TIMING_PRECISION_MS, ownedMs),
      });
      rawSegments.push({
        start_sample: inputStart,
        end_sample: inputEnd,
        text: fullText,
        timing_precision_ms: Math.max(
          SEGMENT_TIMING_PRECISION_MS,
          Math.round(request.sample_count / 16),
        ),
      });
    }
  } else {
    throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  }
  try {
    return validateSttResult(
      {
        type: "result",
        job_id: request.job_id,
        attempt_generation: request.attempt_generation,
        segments,
        raw_segments: rawSegments,
        model_info: {
          engine: "openai-compatible/audio-transcriptions",
          model: model.slice(0, 512),
          revision: "unknown",
        },
      },
      request,
    );
  } catch {
    throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
  }
}

// Servers that rejected verbose_json (e.g. older vLLM) get plain json for this process.
const plainJsonServers = new Set<string>();

export class WhisperApiTranscriber {
  private readonly options: Required<WhisperApiConfig>;
  constructor(options: WhisperApiConfig) {
    const serverUrl = normalizeWhisperUrl(options.serverUrl);
    if (!serverUrl) throw new WhisperApiError("WHISPER_URL_REQUIRED");
    if (
      typeof options.apiKey !== "string" ||
      options.apiKey.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(options.apiKey)
    )
      throw new WhisperApiError("WHISPER_API_KEY_INVALID");
    this.options = {
      serverUrl,
      apiKey: options.apiKey.trim(),
      model: normalizeWhisperModel(options.model ?? ""),
      timeoutMs:
        Number.isSafeInteger(options.timeoutMs) && options.timeoutMs! > 0
          ? options.timeoutMs!
          : 180000,
    };
  }

  /** POSTs the form and returns the parsed JSON body; throws WhisperApiError codes only. */
  private async post(form: FormData, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const fail = () =>
      new WhisperApiError(
        signal?.aborted
          ? "STT_CANCELLED"
          : timeout.aborted
            ? "WHISPER_API_TIMEOUT"
            : "WHISPER_API_CONNECTION_FAILED",
      );
    let response: Response;
    try {
      response = await fetch(
        `${this.options.serverUrl}${WHISPER_TRANSCRIPTIONS_PATH}`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            ...(this.options.apiKey
              ? { Authorization: `Bearer ${this.options.apiKey}` }
              : {}),
          },
          body: form,
          signal: combined,
          // A redirect is reported, never followed: the key must not reach another origin.
          redirect: "manual",
        },
      );
    } catch {
      throw fail();
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new WhisperApiError("WHISPER_API_REDIRECT_REJECTED");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > RESPONSE_LIMIT) {
      await response.body?.cancel().catch(() => undefined);
      throw new WhisperApiError("WHISPER_API_RESPONSE_TOO_LARGE");
    }
    const chunks: Uint8Array[] = [];
    if (response.body) {
      const reader = response.body.getReader();
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > RESPONSE_LIMIT)
            throw new WhisperApiError("WHISPER_API_RESPONSE_TOO_LARGE");
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof WhisperApiError) throw error;
        throw fail();
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok)
        throw whisperHttpError(
          response.status,
          text,
          response.headers.get("retry-after"),
        );
      throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
    }
    if (!response.ok)
      throw whisperHttpError(
        response.status,
        parsed,
        response.headers.get("retry-after"),
      );
    return parsed;
  }

  /** verbose_json first; servers that reject it fall back to plain json (no timestamps). */
  private async recognize(
    wav: Uint8Array<ArrayBuffer>,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ parsed: unknown; format: "verbose_json" | "json" }> {
    const key = `${this.options.serverUrl} ${this.options.model}`;
    if (!plainJsonServers.has(key)) {
      try {
        return {
          parsed: await this.post(
            buildTranscriptionForm(wav, this.options.model, prompt),
            signal,
          ),
          format: "verbose_json",
        };
      } catch (error) {
        if (
          !(error instanceof WhisperApiError) ||
          error.message !== "WHISPER_API_FORMAT_UNSUPPORTED"
        )
          throw error;
        plainJsonServers.add(key);
      }
    }
    return {
      parsed: await this.post(
        buildTranscriptionForm(wav, this.options.model, prompt, "json"),
        signal,
      ),
      format: "json",
    };
  }

  async transcribe(
    request: SttRequest,
    pcm: Uint8Array,
    signal?: AbortSignal,
  ): Promise<SttResult> {
    validateSttRequest(request, pcm);
    signal?.throwIfAborted();
    // Near-silent owned audio completes as silence without a request: Whisper tends to
    // invent text for silence, and paid APIs bill it. Context margins are not considered.
    const ownedStart = (request.owned_start_sample - request.input_start_sample) * 2;
    const ownedEnd = (request.owned_end_sample - request.input_start_sample) * 2;
    if (!hasSpeechEnergy(pcm.subarray(ownedStart, ownedEnd)))
      return validateSttResult(
        {
          type: "result",
          job_id: request.job_id,
          attempt_generation: request.attempt_generation,
          segments: [],
          raw_segments: [],
          model_info: {
            engine: "openai-compatible/audio-transcriptions/silence-skipped",
            model: this.options.model.slice(0, 512),
            revision: "unknown",
          },
        },
        request,
      );
    // Preview and final requests are identical: the API has no streaming or beam control.
    const { parsed } = await this.recognize(
      pcmToWavBuffer(pcm),
      whisperPrompt(request.glossary),
      signal,
    );
    return mapWhisperResponse(parsed, request, this.options.model);
  }

  /** Sends one second of synthetic silence; no meeting audio leaves the PC. */
  async testConnection(
    signal?: AbortSignal,
  ): Promise<{ format: "verbose_json" | "json" }> {
    const { parsed, format } = await this.recognize(
      pcmToWavBuffer(new Uint8Array(32000)),
      "",
      signal,
    );
    if (
      !record(parsed) ||
      (typeof parsed.text !== "string" && !Array.isArray(parsed.segments))
    )
      throw new WhisperApiError("INVALID_WHISPER_API_RESULT");
    return { format };
  }

  get model(): string {
    return this.options.model;
  }
}
