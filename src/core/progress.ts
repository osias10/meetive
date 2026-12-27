import type { MeetingProcessing } from "../shared/contracts.ts";
import { SAMPLE_RATE } from "./audio.ts";
import type { MeetingStore } from "./store.ts";

/** Audio that must be recognized before its speed says anything about the rest. */
const ESTIMATE_SAMPLES = 30 * SAMPLE_RATE;
/** A pause between two parts longer than this was not spent recognizing. */
const GAP_MS = 1000;

interface SpeechRun {
  startedAt: number;
  claimedAt: number;
  finishedAt: number;
  busyMs: number;
  samples: number;
  failing: boolean;
  /** A part is being recognized right now. */
  busy: boolean;
  /** That part began before this run, so it says nothing about the speed. */
  unmeasured: boolean;
}
const newRun = (at: number): SpeechRun => ({
  startedAt: at,
  claimedAt: at,
  finishedAt: 0,
  busyMs: 0,
  samples: 0,
  failing: false,
  busy: true,
  unmeasured: false,
});

/**
 * Follows recognition and minutes of audio that is already stored, for display only.
 * Amounts come from the meeting database; this class adds what is not stored there:
 * when the work began, how fast it goes and which meeting is being served.
 */
export class ProcessingTracker {
  private runs = new WeakMap<MeetingStore, SpeechRun>();
  /** When the minutes began; null while they wait for the summary settings. */
  private minutes = new WeakMap<MeetingStore, number | null>();
  private current: MeetingStore | null = null;
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A stored part of this meeting is about to be recognized. */
  claimed(store: MeetingStore) {
    const at = this.now();
    this.current = store;
    const run = this.runs.get(store);
    if (run) {
      run.claimedAt = at;
      run.busy = true;
    } else this.runs.set(store, newRun(at));
  }

  finished(store: MeetingStore, samples: number, recognized: boolean) {
    const run = this.runs.get(store);
    if (!run) return;
    const at = this.now();
    // Short parts are dominated by the wait for the next tick, so it counts as well.
    const from =
      run.claimedAt - run.finishedAt <= GAP_MS ? run.finishedAt : run.claimedAt;
    run.finishedAt = at;
    run.failing = !recognized;
    run.busy = false;
    if (run.unmeasured) run.unmeasured = false;
    else if (recognized) {
      run.busyMs += at - from;
      run.samples += samples;
    }
  }

  /** Nothing can be recognized right now. Returns whether that is news. */
  idle(): boolean {
    const changed = this.current !== null;
    this.current = null;
    return changed;
  }

  /** Live capture begins or ends; its backlog is a new piece of work. */
  reset(store: MeetingStore) {
    if (this.runs.get(store)?.busy)
      this.runs.set(store, { ...newRun(this.now()), unmeasured: true });
    else this.runs.delete(store);
    this.minutes.delete(store);
  }

  /** The user stopped the work of this meeting. */
  cancelled(store: MeetingStore) {
    this.runs.delete(store);
    this.minutes.delete(store);
    if (this.current === store) this.current = null;
  }

  /** The user asked for minutes, so their progress is shown from here. */
  minutesRequested(store: MeetingStore) {
    this.minutes.set(store, this.now());
  }

  /** Unfinished minutes go on after a restart or a corrected setting. */
  minutesResumed(store: MeetingStore) {
    if (!this.minutes.has(store) && store.minutesBacklog)
      this.minutes.set(store, this.now());
  }

  of(store: MeetingStore, summaryConfigured: boolean): MeetingProcessing | null {
    const { total, remaining } = store.speechBacklog;
    const run = this.runs.get(store);
    if (remaining) {
      const measured = run && !run.failing && run.samples >= ESTIMATE_SAMPLES;
      return {
        speech: {
          done_samples: total - remaining,
          total_samples: total,
          state: run?.failing
            ? "retrying"
            : run && this.current === store
              ? "running"
              : "waiting",
          started_at: run?.startedAt ?? null,
          remaining_ms: measured
            ? Math.round((remaining * run.busyMs) / run.samples)
            : null,
        },
        minutes: null,
      };
    }
    if (run) {
      this.runs.delete(store);
      this.minutes.set(store, this.now());
    }
    if (!this.minutes.has(store)) return null;
    const backlog = store.minutesBacklog;
    if (!backlog) {
      // Caught up: a later correction is a small update, not part of this work.
      this.minutes.delete(store);
      return null;
    }
    if (!summaryConfigured) {
      this.minutes.set(store, null);
      return null;
    }
    const startedAt = this.minutes.get(store) ?? this.now();
    this.minutes.set(store, startedAt);
    return {
      speech: null,
      minutes: { ...backlog, started_at: startedAt },
    };
  }
}
