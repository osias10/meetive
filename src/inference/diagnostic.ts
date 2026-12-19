import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Synthetic Windows ko-KR speech produced by tools/native-fixture.mjs; never user audio. */
export const DIAGNOSTIC_MANIFEST = Object.freeze({
  filename: "diagnostic-ko.wav",
  bytes: 303084,
  samples: 151520,
  sha256: "17bae41ea0a4c82a45319aa7794fca188a067ed9ecf5b456c31e56af24b43702",
  text: "안녕하세요. 오늘 회의에서는 검색 오류를 검토합니다. 다음 주 금요일까지 문제를 확인하기로 했습니다.",
});

export async function loadDiagnosticPcm(
  nativeDirectory: string,
): Promise<Buffer> {
  let wav: Buffer;
  try {
    wav = await readFile(join(nativeDirectory, DIAGNOSTIC_MANIFEST.filename));
  } catch {
    throw new Error("LOCAL_DIAGNOSTIC_NOT_INSTALLED");
  }
  if (
    wav.length !== DIAGNOSTIC_MANIFEST.bytes ||
    createHash("sha256").update(wav).digest("hex") !==
      DIAGNOSTIC_MANIFEST.sha256
  )
    throw new Error("LOCAL_DIAGNOSTIC_INVALID");
  return wav.subarray(44);
}
