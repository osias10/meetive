import WebSocket from "ws";
import type { ModelInfo, SttRequest, SttResult } from "../shared/contracts.ts";
import { inferenceUrl, type ServerConfig } from "./remote.ts";
import { validateSttResult } from "./validation.ts";

interface Support {
  audio: boolean;
}
interface Completed extends Support {
  text: string;
  model_info: ModelInfo;
}

async function capabilities(
  options: ServerConfig,
  signal: AbortSignal,
): Promise<Support | null> {
  try {
    const response = await fetch(
      inferenceUrl(options.serverUrl, "/v1/capabilities"),
      {
        headers: { Authorization: `Bearer ${options.apiKey}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        redirect: "error",
      },
    );
    if (!response.ok) return null;
    const info = await response.json();
    if (info.protocol_version === 1 && info.stt_realtime === true)
      return { audio: info.stt_audio !== false };
  } catch {
    // A legacy or offline server can still process the queued PCM later.
  }
  return null;
}

// One connection per planner range. The recording path never awaits the network.
class LiveTurn {
  private socket?: WebSocket;
  private pending: Buffer[] = [];
  private samples = 0;
  private ended = false;
  private settled = false;
  private finish!: (result?: Completed) => void;
  readonly result = new Promise<Completed | undefined>((resolve) => {
    this.finish = resolve;
  });
  private timer = setTimeout(() => this.close(), 35000);
  readonly startedAt = Date.now();

  constructor(
    options: ServerConfig,
    support: Promise<Support | null>,
    partial: (text: string) => void,
  ) {
    void support
      .then((mode) => {
        if (this.settled || !mode) return this.close();
        const socket = (this.socket = new WebSocket(
          inferenceUrl(options.serverUrl, "/v1/stt/live", true),
          {
            headers: { Authorization: `Bearer ${options.apiKey}` },
            perMessageDeflate: false,
            followRedirects: false,
            maxPayload: 65536,
            handshakeTimeout: 5000,
          },
        ));
        socket.on("error", () => this.close());
        socket.on("close", () => this.close());
        socket.on("open", () => {
          if (this.settled) return;
          for (const frame of this.pending) socket.send(frame);
          this.pending = [];
          if (this.ended) socket.send('{"type":"end"}');
        });
        socket.on("message", (data, binary) => {
          if (this.settled) return;
          try {
            const msg = !binary && JSON.parse(data.toString());
            if (typeof msg.text !== "string" || msg.text.length > 4000)
              return this.close();
            if (msg.type === "partial") {
              if (!this.ended) partial(msg.text);
            } else if (
              msg.type === "done" &&
              this.ended &&
              msg.sample_count === this.samples
            ) {
              this.close({
                ...mode,
                text: msg.text.trim(),
                model_info: msg.model_info,
              });
            } else this.close();
          } catch {
            this.close();
          }
        });
      })
      .catch(() => this.close());
  }

  append(bytes: Uint8Array) {
    if (this.settled || this.ended || !bytes.length) return;
    this.samples += bytes.length / 2;
    if (
      this.samples > 22 * 16000 ||
      (this.socket?.bufferedAmount ?? 0) > 160000
    )
      return this.close();
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(bytes);
    else if (this.samples <= 5 * 16000) this.pending.push(Buffer.from(bytes));
    else this.close();
  }

  end() {
    if (this.ended || this.settled) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 8000);
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send('{"type":"end"}');
  }

  close(result?: Completed) {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.pending = [];
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.close();
    else if (this.socket?.readyState === WebSocket.CONNECTING)
      this.socket.terminate();
    this.finish(result);
  }
}

/** Completed turns stay in PC memory only until claimed or evicted. */
export class LiveCaptions {
  private readonly controller = new AbortController();
  private support: Promise<Support | null>;
  private next?: Promise<Support | null>;
  private readonly closed = new Map<number, { end: number; turn: LiveTurn }>();
  private current?: LiveTurn;
  private start = 0;
  private end = 0;
  private available = false;
  // null until the server answers; false for a Realtime-only server.
  private audio: boolean | null = null;
  // Set once the provider sends text before a range ends. Commit-only models
  // (e.g. gpt-4o-transcribe) never do, so the Audio preview stays in use.
  private streaming = false;
  private retryAt = 0;
  private skip = false;
  private stopped = false;
  private readonly options: ServerConfig;
  private readonly partial: (text: string) => void;

  constructor(options: ServerConfig, partial: (text: string) => void) {
    this.options = options;
    this.partial = partial;
    this.support = this.probe();
  }

  private async probe() {
    const support = await capabilities(this.options, this.controller.signal);
    this.available = !!support;
    this.audio = support ? support.audio : null;
    this.retryAt = support ? 0 : Date.now() + 30000;
    return support;
  }

  get showingLive() {
    return (
      this.available &&
      !!this.current &&
      (this.streaming || Date.now() - this.current.startedAt < 3000)
    );
  }
  /** Realtime-only servers reject previews; each one would open a new session. */
  get previewAllowed() {
    return this.audio !== false;
  }
  get idle() {
    return this.stopped && !this.closed.size;
  }

  append(bytes: Uint8Array, boundaries: number[]) {
    if (this.stopped) return;
    const frameStart = this.end;
    const frameEnd = frameStart + bytes.length / 2;
    for (const boundary of [...boundaries, frameEnd]) {
      if (boundary <= this.end) continue;
      // Recheck only at a new boundary after an offline start. Never use
      // part of an utterance as if it covered the entire stored range.
      if (!this.skip && this.retryAt) {
        if (Date.now() >= this.retryAt) {
          this.retryAt = 0;
          this.next = undefined;
          this.support = this.probe();
        } else this.skip = true;
      }
      if (this.skip) {
        this.end = boundary;
        if (boundaries.includes(boundary)) this.seal();
        continue;
      }
      if (!this.current) {
        const turn = new LiveTurn(
          this.options,
          this.next ?? this.support,
          (text) => {
            if (this.current !== turn) return;
            if (text) this.streaming = true;
            this.partial(text);
          },
        );
        this.current = turn;
        void turn.result.then(() => {
          if (this.current === turn) {
            this.current = undefined;
            this.skip = true;
            // Clear only live text; a preview stays until its final is stored.
            if (this.streaming) this.partial("");
          }
        });
      }
      this.current.append(
        bytes.subarray(
          (this.end - frameStart) * 2,
          (boundary - frameStart) * 2,
        ),
      );
      this.end = boundary;
      if (boundaries.includes(boundary)) this.seal();
    }
  }

  private seal() {
    if (this.current) {
      this.current.end();
      // The server reserves one STT slot for final jobs. Let the preceding
      // session release its live slot while buffering the next first frame.
      this.next = this.current.result.then(() => this.support);
      if (this.streaming) this.partial("");
      this.closed.set(this.start, { end: this.end, turn: this.current });
      this.current = undefined;
      if (this.closed.size > 8) {
        const first = this.closed.keys().next().value!;
        this.closed.get(first)!.turn.close();
        this.closed.delete(first);
      }
    }
    this.start = this.end;
    this.skip = false;
  }

  stop() {
    this.seal();
    this.stopped = true;
  }

  cancel() {
    this.controller.abort();
    this.current?.close();
    this.current = undefined;
    for (const { turn } of this.closed.values()) turn.close();
    this.closed.clear();
    this.stopped = true;
  }

  async take(
    request: SttRequest,
  ): Promise<{ audio: boolean; result: SttResult } | null> {
    const turn = this.closed.get(request.owned_start_sample);
    if (!turn || turn.end !== request.owned_end_sample) return null;
    const completed = await turn.turn.result;
    this.closed.delete(request.owned_start_sample);
    if (!completed || this.controller.signal.aborted) return null;
    const segments = completed.text
      ? [
          {
            text: completed.text,
            start_sample: request.owned_start_sample,
            end_sample: request.owned_end_sample,
            timing_precision_ms: 1000,
            needs_review: true,
          },
        ]
      : [];
    try {
      const result = validateSttResult(
        {
          type: "result",
          job_id: request.job_id,
          attempt_generation: request.attempt_generation,
          model_info: completed.model_info,
          segments,
          raw_segments: segments,
        },
        request,
      );
      return { audio: completed.audio, result };
    } catch {
      return null;
    }
  }
}
