/** Only controlled error codes cross into UI; upstream bodies can contain meeting text or keys. */
const messages: Record<string, string> = {
  WHISPER_URL_REQUIRED: "원격 Whisper 서버 주소를 설정하세요.",
  INVALID_WHISPER_URL:
    "원격 Whisper 서버 주소를 확인하세요. http:// 또는 https:// 주소만 사용할 수 있으며 계정 정보·쿼리·# 부분은 넣을 수 없습니다.",
  INVALID_WHISPER_MODEL: "원격 Whisper 모델 이름을 확인하세요.",
  WHISPER_API_KEY_INVALID: "원격 Whisper API 키의 형식을 확인하세요.",
  WHISPER_API_AUTH_FAILED:
    "원격 Whisper 키 오류: 인증에 실패했습니다. API 키를 확인하세요.",
  WHISPER_API_QUOTA_EXCEEDED:
    "원격 Whisper 사용 한도를 초과했습니다. 서비스의 결제·한도를 확인하세요.",
  WHISPER_API_BUSY: "원격 Whisper 서버가 혼잡합니다. 잠시 후 다시 시도합니다.",
  WHISPER_API_UNAVAILABLE:
    "원격 Whisper 서버가 준비되지 않았습니다. 잠시 후 다시 시도합니다.",
  WHISPER_API_TIMEOUT:
    "원격 Whisper 응답 시간이 초과되었습니다. 녹음은 PC에 보관되며 다시 시도합니다.",
  WHISPER_API_CONNECTION_FAILED:
    "원격 Whisper 서버에 연결할 수 없습니다. 녹음은 PC에 보관되며 다시 시도합니다.",
  WHISPER_API_ENDPOINT_NOT_FOUND:
    "주소/경로 오류: 서버에서 /v1/audio/transcriptions를 찾을 수 없습니다. 서버 주소를 확인하세요.",
  WHISPER_API_MODEL_NOT_FOUND:
    "모델 오류: 서버에 해당 모델이 없습니다. 모델 이름을 확인하세요.",
  WHISPER_API_FORMAT_UNSUPPORTED:
    "서버가 요청한 응답 형식을 지원하지 않습니다.",
  WHISPER_API_INPUT_TOO_LARGE:
    "원격 Whisper 서버가 음성 파일 크기를 거절했습니다. 서버의 업로드 제한을 확인하세요.",
  WHISPER_API_REDIRECT_REJECTED:
    "서버가 다른 주소로 이동을 요청했습니다. 보안을 위해 따르지 않습니다. 최종 서버 주소를 입력하세요.",
  WHISPER_API_REQUEST_REJECTED:
    "원격 Whisper 서버가 요청을 거절했습니다. 모델 이름과 서버 설정을 확인하세요.",
  WHISPER_API_RESPONSE_TOO_LARGE:
    "원격 Whisper 서버의 응답 크기가 허용 범위를 초과했습니다.",
  INVALID_WHISPER_API_RESULT:
    "원격 Whisper 응답 형식을 확인하지 못했습니다. OpenAI 호환 서버인지 확인하세요.",
};

export function isWhisperErrorCode(code: string): boolean {
  return Object.hasOwn(messages, code);
}

export function whisperConnectionError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return (
    messages[code] ??
    "원격 Whisper 서버 요청을 처리하지 못했습니다. 주소·키·모델과 연결 상태를 확인하세요."
  );
}
