import { test } from "node:test";
import assert from "node:assert/strict";
import { sttErrorText } from "../src/shared/stt-errors.ts";

test("speech failures are shown in words, never as a code or a summary problem", () => {
  for (const code of [
    "INVALID_MODEL_OUTPUT",
    "INPUT_TOO_LARGE",
    "INVALID_REQUEST",
    "UNAUTHORIZED",
    "BUSY",
    "STT_UNAVAILABLE",
    "STT_FAILED",
    "INTERNAL_ERROR",
    "INPUT_TIMEOUT",
    "INVALID_STT_RESULT",
    "REMOTE_STT_TIMEOUT",
    "REMOTE_STT_SEND_FAILED",
    "INVALID_LOCAL_STT_RESULT",
    "LOCAL_ENGINE_START_FAILED",
    "LOCAL_ENGINE_EXIT_3221225501",
    "LOCAL_STT_TIMEOUT",
    "LOCAL_MODEL_NOT_INSTALLED",
  ]) {
    const text = sttErrorText(new Error(code));
    assert.match(text ?? "", /[가-힣]/, code);
    assert.doesNotMatch(text!, /요약|[A-Z]+_[A-Z]+/, code);
  }
  assert.match(
    sttErrorText(
      Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC" }),
    )!,
    /저장공간/,
  );
  // Anything else keeps its existing text, and unknown content is never echoed.
  assert.equal(sttErrorText(new Error("MODEL_NOT_INSTALLED")), undefined);
  assert.equal(
    sttErrorText(new Error("speech LOCAL_ENGINE_EXIT_1")),
    undefined,
  );
});
