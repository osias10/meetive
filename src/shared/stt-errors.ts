/** Only controlled error codes cross into UI; upstream bodies can contain meeting text. */
const unverified =
  "음성 인식 결과를 확인하지 못했습니다. 녹음은 PC에 보관됩니다.";
const rejected =
  "인식 서버가 음성 요청을 처리하지 못했습니다. 녹음은 PC에 보관됩니다. 앱과 서버 버전을 확인하세요.";
const failed = "음성 인식에 실패했습니다. 녹음은 PC에 보관됩니다.";
const busy = "인식 서버가 혼잡합니다. 잠시 후 다시 시도합니다.";
const slow =
  "음성 인식 응답이 지연되었습니다. 녹음은 PC에 보관되며 다시 시도합니다.";
const messages: Record<string, string> = {
  // The server uses these codes for summaries too; here they are about speech.
  INVALID_MODEL_OUTPUT: unverified,
  INVALID_STT_RESULT: unverified,
  INVALID_LOCAL_STT_RESULT: unverified,
  INPUT_TOO_LARGE: rejected,
  REQUEST_TOO_LARGE: rejected,
  INVALID_REQUEST: rejected,
  INVALID_STT_REQUEST: failed,
  STT_FAILED: failed,
  INTERNAL_ERROR: failed,
  REMOTE_STT_FAILED: failed,
  LOCAL_MODEL_NOT_INSTALLED:
    "로컬 음성 모델 파일을 찾을 수 없습니다. 녹음은 PC에 보관됩니다. 설정에서 모델을 다시 설치하세요.",
  LOCAL_ENGINE_START_FAILED:
    "로컬 인식 모듈을 실행하지 못했습니다. 녹음은 PC에 보관됩니다. 백신 차단 여부를 확인하거나 앱을 다시 설치하세요.",
  LOCAL_STT_TIMEOUT:
    "로컬 음성 인식 시간이 초과되었습니다. 녹음은 PC에 보관됩니다. 설정에서 더 작은 모델을 선택해 보세요.",
  UNAUTHORIZED: "인식 서버 인증에 실패했습니다. API 키를 확인하세요.",
  BUSY: busy,
  ALREADY_RUNNING: busy,
  STT_UNAVAILABLE:
    "인식 서버가 준비되지 않았습니다. 녹음은 PC에 보관되며 다시 시도합니다.",
  REMOTE_STT_TIMEOUT: slow,
  INPUT_TIMEOUT: slow,
  REMOTE_STT_SEND_FAILED:
    "인식 서버로 음성을 보내지 못했습니다. 녹음은 PC에 보관되며 다시 시도합니다.",
};

/** Undefined for codes that are not specific to speech recognition. */
export function sttErrorText(error: unknown): string | undefined {
  const code = error instanceof Error ? error.message : "";
  const exit = /^LOCAL_ENGINE_EXIT_([A-Z0-9_-]{1,40})$/.exec(code);
  if (exit)
    return `로컬 인식 모듈이 비정상 종료되었습니다(코드 ${exit[1]}). 녹음은 PC에 보관됩니다. 설정에서 다른 모델이나 CPU를 선택해 보세요.`;
  if (error instanceof Error && "code" in error && error.code === "ENOSPC")
    return "저장공간이 부족해 음성을 인식하지 못했습니다. 녹음은 PC에 보관됩니다. 공간을 확보한 뒤 다시 시도하세요.";
  return Object.hasOwn(messages, code) ? messages[code] : undefined;
}
