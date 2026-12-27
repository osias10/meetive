/**
 * For a request that was too large: what to say when it cannot be made smaller.
 * Null for other errors. With a direct vLLM connection this app sets the limits.
 */
export function summaryStoppedText(error: unknown, direct: boolean): string | null {
  const code = error instanceof Error ? error.message : "";
  const output = code === "SUMMARY_TRUNCATED";
  if (!output && !/^(?:INPUT_TOO_LARGE|TOKEN_LIMIT_EXCEEDED|CONTEXT_LENGTH_EXCEEDED)$/.test(code))
    return null;
  return `발언을 하나씩 나누어도 요약 ${output ? "결과가 출력" : "내용이 입력"} 한도를 넘어 회의록 정리를 멈췄습니다. ` +
    (direct
      ? "vLLM 직접 연결은 한도가 고정되어 있습니다. 한도를 조절하려면 Meetive 서버로 연결하세요."
      : `Meetive 서버의 최대 ${output ? "출력" : "입력"} 토큰을 늘린 뒤 다시 시도하세요.`);
}

/** Only controlled error codes cross into UI; upstream bodies can contain meeting text. */
export function summaryConnectionError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  const messages: Record<string, string> = {
    VLLM_URL_REQUIRED: "vLLM 서버 주소를 저장하세요.",
    INVALID_VLLM_URL: "HTTP 또는 HTTPS vLLM 서버 주소를 확인하세요.",
    VLLM_MODEL_REQUIRED: "요약에 사용할 vLLM 모델 ID를 저장하세요.",
    VLLM_MODEL_NOT_FOUND: "선택한 모델이 서버에 없습니다. 모델 목록을 다시 불러오세요.",
    VLLM_API_KEY_INVALID: "vLLM API 키의 형식을 확인하세요.",
    VLLM_AUTH_FAILED: "vLLM 인증에 실패했습니다. API 키를 확인하세요.",
    VLLM_TOKENIZER_UNSUPPORTED: "서버에서 토큰 계산 API를 사용할 수 없습니다. /tokenize 경로를 확인하세요.",
    VLLM_STRUCTURED_OUTPUT_UNSUPPORTED: "서버가 필요한 JSON 구조화 출력을 지원하지 않습니다. vLLM 설정과 모델을 확인하세요.",
    VLLM_API_UNSUPPORTED: "필요한 vLLM API를 사용할 수 없습니다. 서버 주소와 API 경로를 확인하세요.",
    VLLM_ENDPOINT_NOT_FOUND: "필요한 vLLM API를 찾을 수 없습니다. 서버 주소와 프록시 경로를 확인하세요.",
    VLLM_TOKENIZE_UNSUPPORTED: "서버에서 토큰 계산 API를 사용할 수 없습니다. /tokenize 경로를 확인하세요.",
    VLLM_TOKENIZER_INVALID: "서버가 올바른 토큰 계산 결과를 반환하지 않았습니다.",
    VLLM_INVALID_MODELS: "서버의 모델 목록 형식을 확인할 수 없습니다.",
    VLLM_REQUEST_REJECTED: "서버가 요약 요청을 거절했습니다. 선택한 모델과 vLLM 설정을 확인하세요.",
    INVALID_TOKENIZER_RESULT: "서버가 올바른 토큰 계산 결과를 반환하지 않았습니다.",
    INVALID_MODEL_LIST: "서버의 모델 목록 형식을 확인할 수 없습니다.",
    INVALID_MODEL_OUTPUT: "요약 응답의 형식이나 근거를 확인하지 못했습니다.",
    INVALID_SUMMARY_RESULT: "요약 응답의 형식이나 근거를 확인하지 못했습니다.",
    INVALID_SUMMARY_EVIDENCE: "요약에 올바르지 않은 발언 근거가 포함되어 반영하지 않았습니다.",
    INVALID_SUMMARY_TARGET: "요약이 변경할 수 없는 항목을 수정하려 하여 반영하지 않았습니다.",
    MISSING_ORIGINAL_EVIDENCE: "기존 항목의 원문 근거가 빠져 요약을 반영하지 않았습니다.",
    SUMMARY_BUSY: "vLLM 서버가 혼잡합니다. 잠시 후 다시 시도합니다.",
    SUMMARY_UNAVAILABLE: "vLLM 서버가 준비되지 않았습니다. 잠시 후 다시 시도합니다.",
    SUMMARY_CONNECTION_FAILED: "요약 서버에 연결할 수 없습니다. 주소와 연결 상태를 확인하세요.",
    SUMMARY_CANCELLED_OR_TIMEOUT: "요약 요청이 취소되었거나 응답 시간이 초과되었습니다.",
    SUMMARY_RESPONSE_TOO_LARGE: "요약 서버의 응답 크기가 허용 범위를 초과했습니다.",
    SUMMARY_TRUNCATED: "요약 결과가 잘려 더 작은 입력 범위로 다시 처리합니다.",
    INPUT_TOO_LARGE: "요약 입력이 커서 더 작은 범위로 나누어 처리합니다.",
  };
  return messages[code] ?? (/^[A-Z0-9_]{1,80}$/.test(code) ? code : "요약 서버 요청을 처리하지 못했습니다. 주소·모델·연결 상태를 확인하세요.");
}
