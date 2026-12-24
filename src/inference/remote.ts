import WebSocket from "ws";
import type {
  SttRequest,
  SttResult,
  SummaryRequest,
  SummaryResult,
} from "../shared/contracts.ts";
import {
  validateSttRequest,
  validateSttResult,
  validateSummaryResult,
} from "./validation.ts";

export interface ServerConfig {
  serverUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

export function inferenceUrl(
  serverUrl: string,
  path: string,
  websocket = false,
): URL {
  let result: URL;
  try {
    result = new URL(serverUrl);
  } catch {
    throw new Error("INVALID_SERVER_URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
    result.hostname,
  );
  if (
    !["https:", "http:"].includes(result.protocol) ||
    (result.protocol === "http:" && !loopback) ||
    result.username ||
    result.password ||
    result.search ||
    result.hash
  )
    throw new Error("HTTPS_SERVER_REQUIRED");
  result.pathname = `${result.pathname.replace(/\/$/, "")}${path}`;
  if (websocket)
    result.protocol = result.protocol === "https:" ? "wss:" : "ws:";
  return result;
}

export class RemoteTranscriber {
  private readonly options: ServerConfig;
  constructor(options: ServerConfig) {
    this.options = options;
  }

  async transcribe(
    request: SttRequest,
    pcm: Uint8Array,
    signal?: AbortSignal,
    hasRealtimeBackup = false,
  ): Promise<SttResult> {
    validateSttRequest(request, pcm);
    signal?.throwIfAborted();
    const url = inferenceUrl(this.options.serverUrl, "/v1/stt", true);
    if (!this.options.apiKey) throw new Error("SERVER_API_KEY_REQUIRED");
    return await new Promise<SttResult>((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          ...(hasRealtimeBackup ? { "X-Meetive-Features": "realtime-backup" } : {}),
        },
        maxPayload: 2 * 1024 * 1024,
        handshakeTimeout: 15000,
        perMessageDeflate: false,
        followRedirects: false,
      });
      let settled = false;
      const finish = (error?: Error, result?: SttResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        // A response is single-use; closing the transport releases request/session memory server-side.
        if (socket.readyState === WebSocket.OPEN) socket.close();
        else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        if (error) reject(error);
        else resolve(result!);
      };
      const cancel = () => finish(new Error("STT_CANCELLED"));
      const timer = setTimeout(
        () => finish(new Error("REMOTE_STT_TIMEOUT")),
        this.options.timeoutMs ?? 180000,
      );
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const send = (data: string | Buffer) =>
        new Promise<void>((sent, failed) => {
          socket.send(data, (error) => (error ? failed(error) : sent()));
        });
      socket.on("open", () => {
        void (async () => {
          await send(JSON.stringify(request));
          for (
            let offset = 0;
            offset < pcm.length && !settled;
            offset += 32000
          ) {
            await send(
              Buffer.from(
                pcm.buffer,
                pcm.byteOffset + offset,
                Math.min(32000, pcm.length - offset),
              ),
            );
          }
          if (!settled) await send(JSON.stringify({ type: "end" }));
        })().catch(() => finish(new Error("REMOTE_STT_SEND_FAILED")));
      });
      socket.on("message", (data, binary) => {
        if (binary) {
          finish(new Error("INVALID_STT_RESULT"));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          finish(new Error("INVALID_STT_RESULT"));
          return;
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "type" in parsed &&
          ["ready", "started"].includes(String(parsed.type))
        )
          return;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "error" in parsed &&
          typeof parsed.error === "object" &&
          parsed.error !== null
        ) {
          const error = parsed.error as { code?: unknown };
          const code =
            typeof error.code === "string" &&
            /^[A-Z0-9_]{1,80}$/.test(error.code)
              ? error.code
              : "REMOTE_STT_FAILED";
          finish(new Error(code));
          return;
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "type" in parsed &&
          parsed.type === "error"
        ) {
          const code =
            "code" in parsed &&
            typeof parsed.code === "string" &&
            /^[A-Z0-9_]{1,80}$/.test(parsed.code)
              ? parsed.code
              : "REMOTE_STT_FAILED";
          finish(new Error(code));
          return;
        }
        try {
          finish(undefined, validateSttResult(parsed, request));
        } catch {
          finish(new Error("INVALID_STT_RESULT"));
        }
      });
      socket.on("error", () =>
        finish(new Error("REMOTE_STT_CONNECTION_FAILED")),
      );
      socket.on("close", () => {
        if (!settled) finish(new Error("REMOTE_STT_DISCONNECTED"));
      });
    });
  }
}

/** Asks a Meetive server that knows item links to return them; older servers ignore it. */
export const SUMMARY_FEATURES_HEADER = "X-Meetive-Features";
export const SUMMARY_LINKS_FEATURE = "summary-links";

/**
 * Older Meetive servers reject unknown item fields, so stored links never leave
 * the PC in a server request; the model still sees items by id and kind.
 */
export function summaryRequestBody(request: SummaryRequest): string {
  return JSON.stringify({
    ...request,
    items: request.items.map(
      ({ topic_item_id: _topic, derived_from_item_ids: _derived, ...item }) =>
        item,
    ),
  });
}

export class SummaryClient {
  private readonly options: ServerConfig;
  constructor(options: ServerConfig) {
    this.options = options;
  }
  async summarize(
    request: SummaryRequest,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    if (!this.options.apiKey) throw new Error("SERVER_API_KEY_REQUIRED");
    const combinedSignal = signal
      ? AbortSignal.any([
          signal,
          AbortSignal.timeout(this.options.timeoutMs ?? 120000),
        ])
      : AbortSignal.timeout(this.options.timeoutMs ?? 120000);
    let response: Response;
    try {
      response = await fetch(
        inferenceUrl(this.options.serverUrl, "/v1/summary"),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
            [SUMMARY_FEATURES_HEADER]: SUMMARY_LINKS_FEATURE,
          },
          body: summaryRequestBody(request),
          signal: combinedSignal,
          redirect: "error",
        },
      );
    } catch {
      throw new Error(
        combinedSignal.aborted
          ? "SUMMARY_CANCELLED_OR_TIMEOUT"
          : "SUMMARY_CONNECTION_FAILED",
      );
    }
    if (!response.body) throw new Error("INVALID_SUMMARY_RESULT");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2 * 1024 * 1024)
          throw new Error("SUMMARY_RESPONSE_TOO_LARGE");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("INVALID_SUMMARY_RESULT");
    }
    if (!response.ok) {
      if (
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error &&
        typeof parsed.error === "object" &&
        "code" in parsed.error &&
        typeof parsed.error.code === "string" &&
        /^[A-Z0-9_]{1,80}$/.test(parsed.error.code)
      ) {
        throw new Error(parsed.error.code);
      }
      throw new Error(`SUMMARY_HTTP_${response.status}`);
    }
    return validateSummaryResult(parsed, request);
  }
}
