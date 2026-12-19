import assert from "node:assert/strict";
import test from "node:test";
import { speechInputWindow } from "../src/inference/speech-window.ts";
import type { SttRequest } from "../src/shared/contracts.ts";

const request: SttRequest = {
  type: "start",
  job_id: "speech-window",
  attempt_generation: 1,
  stream_id: "stream",
  purpose: "final",
  sample_rate: 16000,
  input_start_sample: 32000,
  owned_start_sample: 32000,
  owned_end_sample: 192000,
  sample_count: 160000,
  language: "ko",
  glossary: [],
};

test("short leading and trailing pauses remain unchanged in recognition input", () => {
  assert.deepEqual(
    speechInputWindow(request, [{ start_sample: 1000, end_sample: 150000 }]),
    {
      start_sample: 0,
      end_sample: 160000,
    },
  );
});

test("only long outer silence is cropped with padding while internal gaps remain continuous", () => {
  assert.deepEqual(
    speechInputWindow(request, [
      { start_sample: 32000, end_sample: 48000 },
      { start_sample: 80000, end_sample: 112000 },
    ]),
    { start_sample: 28800, end_sample: 115200 },
  );
  assert.deepEqual(
    speechInputWindow(request, [{ start_sample: 1000, end_sample: 112000 }]),
    {
      start_sample: 0,
      end_sample: 115200,
    },
  );
  assert.deepEqual(
    speechInputWindow(request, [{ start_sample: 32000, end_sample: 150000 }]),
    {
      start_sample: 28800,
      end_sample: 160000,
    },
  );
});
