# Meetive 추론 서버

서버는 작업 입력과 결과를 실행 중 메모리에서 처리합니다. 회의·녹음·전사·회의록·재시도 기록은 PC가 소유합니다. 서버에는 DB, 파일 업로드 API, 작업 결과 조회 API, 백업 볼륨이 없습니다.

## 개발 서버 실행

Python 3.12 이상이 필요합니다. 저장소 루트에서 PowerShell로 실행합니다.

```powershell
python -m venv services/server/.venv
& services/server/.venv/Scripts/python.exe -m pip install -e 'services/server[test]'
$env:MEETIVE_MOCK = '1'
$env:MEETIVE_API_KEYS = 'development-only-key-change-me'
$env:MEETIVE_DASHBOARD_USER = 'admin'
$env:MEETIVE_DASHBOARD_PASSWORD = 'development-only-password-change-me'
$env:MEETIVE_DASHBOARD_COOKIE_SECURE = '0' # 로컬 HTTP 개발에만 사용
& services/server/.venv/Scripts/python.exe -m meeting_server.cli
```

기본 주소는 `http://127.0.0.1:8000`입니다. 클라이언트에는 같은 주소와 키를 설정합니다. 실제 서버 연결은 HTTPS/WSS를 사용하며, HTTP는 로컬 개발에 한정합니다. `MEETIVE_MOCK=1`을 명시해야 모의 엔진이 켜집니다. 실제 모델 초기화 실패 시 모의 엔진으로 전환하지 않습니다.

모의 엔진은 음성 인식이나 요약 품질을 검증하지 않습니다. 0으로 채운 PCM에는 빈 전사를, 그 외에는 고정된 모의 발언을 반환합니다. 모의 요약은 입력 발언을 topic 항목으로 옮기며, 원문 revision을 수정하면 해당 fixture 항목의 텍스트와 근거 revision을 갱신합니다. 결정·취소 등 의미를 추론하는 동작은 아닙니다. 두 응답 모두 `model_info.engine="mock"`을 명시합니다.

시험은 다음 명령으로 실행합니다.

```powershell
Push-Location services/server
& .venv/Scripts/python.exe -m pytest -q
Pop-Location
```

## 서버 대시보드

서버 주소의 `/dashboard`를 브라우저에서 엽니다. 개발 서버는 `http://127.0.0.1:8000/dashboard`, 운영 서버는 `https://서버주소/dashboard`입니다. 루트 주소 `/`도 대시보드로 이동합니다. **대시보드 전용 아이디·비밀번호**로 로그인합니다. 데스크톱 앱의 API 키는 기존처럼 앱에서 사용합니다.

운영에서는 `MEETIVE_DASHBOARD_USER`를 설정하고, 최소 16자 비밀번호를 `MEETIVE_DASHBOARD_PASSWORD_FILE`로 지정한 별도 secret 파일에 저장합니다. 개발할 때만 `MEETIVE_DASHBOARD_PASSWORD` 환경변수로 직접 지정할 수 있습니다. 아이디와 비밀번호를 모두 설정하지 않으면 로그인은 503으로 거절됩니다. 로그인 세션은 `HttpOnly`, `SameSite=Strict`, `Secure` 쿠키로 12시간 유지되며 로그아웃 또는 gateway 재시작 시 무효화됩니다. `MEETIVE_DASHBOARD_COOKIE_SECURE=0`은 로컬 HTTP 개발에서만 사용합니다. 로그인 실패는 접속 IP별 1분에 5회까지 허용합니다.

- Whisper·LLM의 준비 상태, 연결 방식, 모델·버전·주소
- 현재 수신/추론 요청 수와 동시 실행 상한, 완료·실패 건수
- 평균·최근 추론 처리 시간, 혼잡·중복 거절 건수, 최근 오류 코드
- 서버 및 각 서비스 가동 시간, 마지막 상태 갱신 시각

5초마다 상태를 갱신하며 다른 탭으로 이동하면 자동 갱신을 멈춥니다. 페이지를 새로고침해도 유효한 세션으로 다시 상태를 조회합니다. 외부 API의 `연결 설정 완료`는 URL과 wrapper가 준비되었다는 의미입니다. 대시보드 조회는 외부 추론을 실행하지 않습니다. 실제 연결 성공·실패는 마지막 추론 결과로 표시하며, 결과가 오래되면 현재 가용성과 다를 수 있습니다. backend 연결 장애 시 해당 서비스는 `서버 연결 불가`, 대시보드 갱신 장애 시 마지막 정보임을 표시합니다.

통계는 각 wrapper의 프로세스 메모리에만 유지하며 재시작 시 초기화됩니다. 성공·실패와 처리 시간은 **실행된 추론** 기준이며 업로드 실패, 인증·형식 오류, 준비 전 거절은 포함하지 않습니다. 현재 요청 수에는 STT 업로드 중 슬롯도 포함합니다. 회의 내용, 요청 식별자, 원래 오류 메시지, 인증 키는 상태 응답에 포함하지 않습니다. 비밀번호는 로그인 요청에만 사용하며 브라우저 저장소에 보관하지 않습니다.

상태 API는 `GET /v1/status`이며 기존 Bearer 인증 또는 대시보드 세션 쿠키가 필요합니다. 대시보드 세션은 이 API에만 적용되고 `/v1/summary`, `/v1/stt`, `/v1/capabilities`에는 사용할 수 없습니다. gateway는 내부 키로 두 wrapper의 상태를 모읍니다. HTML/CSS/JS만 인증 없이 제공되고 상태 응답은 캐시하지 않습니다. 배포 시 gateway와 두 wrapper를 함께 업데이트합니다. worker/replica는 기존처럼 각 1개여야 집계와 동시 실행 상한이 일치합니다.

브라우저 시험은 저장소 루트에서 `node tools/dashboard-e2e.mjs`로 실행합니다. 서버 venv와 Playwright 브라우저가 필요하며 Windows에서는 설치된 Edge도 사용합니다. 시험은 loopback 모의 서버를 잠시 띄워 인증·갱신·장애 표시·모바일 레이아웃을 확인하고 `.test-data/dashboard-*`에 화면과 결과를 저장합니다.

## API 계약

### 서버 경유 Audio 및 Realtime

[배포 설정](../../deploy/README.md#음성-인식-경로-선택)과 [구간별 결과 선택](../../docs/stt-routing.md)을 참고하세요. 인증된 `GET /v1/capabilities`의 `stt_audio`, `stt_realtime`은 설정된 외부 전사 경로입니다. API 키와 외부 주소는 클라이언트가 지정하지 않습니다.

`WSS /v1/stt/live`는 Bearer 인증 후 한 발화의 16 kHz 모노 PCM16LE를 최대 16,000바이트씩 이진 프레임으로 받습니다. 총 22초 이내의 구간에 마지막으로 `{"type":"end"}`를 보냅니다. 서버는 `{"type":"partial","text":"…"}`로 누적 자막을 전송한 뒤 `type=done`, `text`, `sample_count`, `model_info`를 반환합니다. 완료 전 연결이 종료되면 임시 자막을 확정하지 않습니다.

확정 작업은 기존 `/v1/stt` 계약을 유지합니다. 클라이언트가 동일 구간의 유효한 Realtime 결과를 이미 가지고 있으면 `X-Meetive-Features: realtime-backup`을 보내 서버가 Audio 실패 때 그 구간을 Realtime으로 다시 보내는 것을 방지합니다. Realtime만 설정된 경우 녹음 중에 받은 완료 결과를 그대로 사용하고 누락된 구간이나 가져온 파일만 전송합니다.

### 외부 Whisper 연결

운영용 STT wrapper는 `WHISPER_BASE_URL`을 설정하면 외부의 OpenAI 호환 Whisper API를 사용합니다. 예: `https://whisper.example.com` 또는 `https://whisper.example.com/v1`. `STT_MODEL_NAME`에는 해당 서버에 등록된 모델 이름을 넣고, 인증이 필요하면 `WHISPER_API_KEY_FILE`에 키 파일 경로를 지정합니다. `STT_MODEL_REVISION`은 확인된 경우에만 입력하며 비어 있으면 결과에 `unknown`을 기록합니다. 이 모드에서 Meetive는 Whisper 모델이나 프로세스를 실행하지 않습니다. 기존 `STT_MODEL_PATH`를 사용하는 로컬 faster-whisper 경로는 별도 수동 구성에서만 사용합니다.

STT wrapper는 받은 PCM을 메모리에서 WAV로 변환하여 `POST /v1/audio/transcriptions`에 multipart로 보냅니다. `verbose_json` segment timestamp, `temperature=0`, 용어집 `prompt`를 우선 요청하고 서버가 거절한 옵션만 빼고 다시 보냅니다. 형식만 거절되면 용어집을 유지한 `json`을 사용합니다. `temperature`가 거절되면 Wyoming 호환 최소 필드(`file`, `model`, `language`, `response_format=json`)로 바꿉니다. 용어집이 길어서 거절된 경우에는 해당 요청에서만 용어집을 뺍니다. 거절된 형식과 옵션은 서버 재시작까지 다시 보내지 않습니다. `verbose_json` 요청에 timestamp 없이 문장만 돌려주는 서버는 앞뒤 문맥이 중복되지 않도록 소유 구간만 다시 전송하고 이후 `json`을 사용합니다. `WHISPER_FORMAT=json`은 첫 요청부터 최소 필드를 사용합니다. timestamp가 없는 결과는 소유 구간 전체에 놓고 검토 필요로 표시합니다. 리디렉션은 따르지 않으며 응답 크기를 제한합니다. 서버의 `/health/ready`는 외부 Whisper의 실시간 가용성 검사가 아니므로 배포 후 합성 음성으로 연결을 확인해야 합니다.

앱의 `/v1/*` 요청은 `Authorization: Bearer <key>`가 필요합니다. 대시보드의 `GET /v1/status`만 브라우저 로그인 세션도 받습니다. 앱 키는 환경변수 `MEETIVE_API_KEYS`의 줄바꿈 목록 또는 `MEETIVE_API_KEYS_FILE`로 설정합니다. 운영에서는 파일 secret을 사용하고 클라이언트별 키를 발급합니다. 키를 URL에 넣지 않습니다. 최소 길이는 16자이며 운영 키는 충분한 난수로 생성합니다.

`GET /v1/capabilities`:

```json
{"protocol_version":1,"stt_ready":true,"stt_audio":true,"stt_realtime":false,"summary_ready":true,"stt_model":"large-v3-turbo","summary_model":"meeting-summary","stt_model_revision":"unknown","summary_model_revision":"<summary-commit>","max_stt_requests":2,"max_summary_requests":1,"sample_rate":16000,"max_stt_samples":352000,"max_stt_bytes":704000,"input_max_tokens":6000,"summary_output_max_tokens":1024,"summary_context_max_tokens":8192}
```

`stt_ready`는 원격 Whisper 모드에서는 wrapper의 연결 설정 완료를 뜻하며 외부 서버의 실제 가용성을 확인하지 않습니다. `summary_ready`는 외부 LLM 모드에서는 같은 연결 설정 준비 상태이며, 로컬 모드에서는 요약 모델 준비 상태입니다. 둘 다 유휴 슬롯을 예약하거나 성능 합격을 뜻하지 않습니다. gateway가 backend에 연결하지 못하면 해당 readiness는 false입니다. 원격 모델 revision을 설정하지 않으면 `unknown`으로 표시합니다.

`GET /health/live`는 프로세스 생존 시 200이며 `/health`는 같은 동작의 호환 경로입니다. `GET /health/ready`는 STT role의 연결 설정 또는 로컬 모델, summary role의 요약 모델, all/gateway role의 두 wrapper가 준비된 경우만 200이고 그 외에는 503입니다. gateway는 실제 두 backend의 capability를 확인합니다. health 경로는 컨테이너 내부 확인용이며 Nginx 외부 경로로 노출하지 않습니다.

### STT: `WSS /v1/stt`

연결 하나에서 작업 하나를 처리합니다. 별도 ready ACK 없이 start JSON, binary PCM, end JSON 순서로 전송합니다.

```json
{"type":"start","job_id":"unit-uuid","attempt_generation":1,"stream_id":"stream-uuid","purpose":"final","sample_rate":16000,"input_start_sample":0,"owned_start_sample":0,"owned_end_sample":320000,"sample_count":336000,"language":"ko","glossary":["미티브"]}
```

- 음원은 16 kHz, mono, signed PCM16 little endian입니다. WAV 헤더를 보내지 않습니다.
- binary frame을 여러 번 보낼 수 있습니다. 각 frame은 짝수 byte이며 총 byte 수가 `sample_count * 2`와 일치해야 합니다.
- 최대 입력은 22초, 352,000 samples, 704,000 bytes입니다. 소유 구간 외 좌우 문맥을 포함한 상한입니다.
- 모든 sample 위치는 해당 stream의 절대 정수 위치이며 JavaScript 안전 정수 범위입니다. 소유 구간은 입력 구간 안에 있어야 합니다.
- 업로드는 start 이후 총 30초 내 완료해야 합니다. 마지막 제어 메시지는 `{"type":"end"}`입니다.
- `purpose`는 `preview` 또는 `final`입니다. 두 종류가 공통 STT 슬롯을 사용합니다. Realtime만 설정한 서버는 `preview`를 `PREVIEW_UNAVAILABLE`로 거절합니다.

결과 예:

```json
{"type":"result","job_id":"unit-uuid","attempt_generation":1,"segments":[{"start_sample":1600,"end_sample":24000,"text":"일정을 확인하겠습니다.","timing_precision_ms":1000,"needs_review":false}],"model_info":{"engine":"openai-compatible/audio-transcriptions","model":"large-v3-turbo","revision":"unknown"}}
```

외부 Whisper의 segment timestamp를 sample 좌표로 바꾸고 소유 구간과 교차하는 부분만 남깁니다. 경계를 넘는 segment에는 `needs_review=true`를 붙입니다. plain JSON처럼 timestamp가 없으면 소유 구간만 보내 전체 소유 구간에 배치하며, 앞뒤 문맥이 섞인 결과에만 `needs_review=true`를 붙입니다. `timing_precision_ms`는 제공한 시간 표현의 해상도이며 실제 인식 오차 보증이 아닙니다. 로컬 faster-whisper 경로는 word timestamp의 중간점으로 소유 구간을 결정합니다.

응답에는 선택 배열 `raw_segments`도 포함됩니다. 구조는 `segments`와 같지만 word 소유 구간으로 자르기 전 모델의 전체 `segment.text`를 공백까지 보존합니다. 시간은 절대 sample 좌표로 변환하고 실제 전송된 입력 구간 안으로만 제한합니다. `segments`는 소유 구간, `raw_segments`는 문맥을 포함한 입력 구간으로 각각 검증합니다. PC는 원래 응답을 보관해 경계의 모호한 발언을 다시 검토할 수 있습니다. 서버는 이 원래 출력 역시 요청 중 메모리에서만 유지하며 파일이나 결과 cache로 저장하지 않습니다. 원래 출력을 제공하지 않는 호환 엔진은 필드를 생략하며 null을 보내지 않습니다.

### 요약: `POST /v1/summary`

`LLM_BASE_URL`을 설정하면 외부 OpenAI 호환 Chat Completions API를 사용합니다. `SUMMARY_MODEL_NAME`으로 모델 이름을, `LLM_API_KEY` 또는 `LLM_API_KEY_FILE`로 선택적 인증 키를 지정합니다. `MEETIVE_OWN_VLLM=0`으로 설정하며 로컬 모델 경로·revision은 필요하지 않습니다. URL 끝의 `/v1`은 선택이고 프록시 경로 접두사도 허용합니다. `response_format=json_schema`와 `max_tokens`를 지원하는 서버가 필요합니다. GPU 없는 전체 구성은 [compose.cpu.yaml](../../deploy/compose.cpu.yaml)과 [설정 예제](../../deploy/.env.cpu.example)를 사용합니다.

`Content-Type: application/json`만 받습니다. multipart/file upload는 받지 않습니다. 본문 상한은 1 MiB입니다. 요청·결과의 정확한 스키마는 `meeting_server/contracts.py`와 클라이언트 `src/shared/contracts.ts`에 있습니다.

```json
{"request_id":"request-uuid","mode":"live","segments":[{"id":"segment-uuid","revision":1,"text":"다음 주 배포를 제안합니다.","start_sample":0,"end_sample":16000}],"items":[],"meeting_date":"2026-10-10","timezone":"Asia/Seoul","glossary":[]}
```

`meeting_date`는 지정 timezone 기준 `YYYY-MM-DD` 날짜입니다. 입력에는 현재 발언과 관련된 기존 항목, 기존 항목을 수정할 때 필요한 원문 근거를 함께 보냅니다. 원문을 수정한 뒤 재요약할 때는 선택 배열 `prior_segments`에 기존 항목이 인용하는 과거 revision 원문을 넣습니다. 구조는 `segments`와 같습니다. 과거 revision은 기존 근거 해석에만 쓰며, 출력 evidence는 최신 `segments`의 ID/revision만 참조할 수 있습니다. 서버가 이전 회의 내용을 찾아 보충하지 않습니다.

서버의 [요약 토큰 상한](../../deploy/README.md#요약-토큰-상한)은 `LLM_MAX_TOKENS`(출력, 기본 1024), `LLM_MAX_INPUT_TOKENS`(입력, 기본 6000), `LLM_CONTEXT_TOKENS`(전체, 기본 8192)로 설정합니다. 로컬 vLLM은 시스템 지침·출력 schema·자료·chat template까지 포함한 실제 tokenizer 결과를 입력 상한과 비교합니다. tokenizer와 생성에 같은 `enable_thinking=false`를 전달합니다. 외부 LLM 모드의 기본값은 tokenizer 사전 검사 없이 외부 API의 context 제한을 사용하고, 초과 오류를 `INPUT_TOO_LARGE`로 변환하여 PC가 입력을 나누게 합니다. 외부 vLLM에서 `LLM_TOKENIZE=1`로 사전 검사와 template 옵션을 켤 수 있습니다. 최대 12개 변경을 허용하며 JSON schema, 상태, 근거 ID/revision, 기존 항목 및 수동 잠금을 다시 검사합니다. 명시되지 않은 담당자·기한은 null이어야 합니다. 구조 검증이 사실성/품질 검증을 대신하지 않으므로 최종 승인과 근거 확인은 PC에서 수행합니다.

오류는 `{"error":{"code":"BUSY","message":"...","retryable":true}}` 형식입니다. 오류에는 요청 본문이나 모델 응답을 포함하지 않습니다.

| 오류 | HTTP | 처리 |
|---|---:|---|
| `UNAUTHORIZED` | 401 | 키 설정 확인 |
| `INVALID_REQUEST` | 400 | 요청 형식 수정 |
| `REQUEST_TOO_LARGE`, `INPUT_TOO_LARGE` | 413 | PC에서 입력 분할 |
| `ALREADY_RUNNING` | 409 | 같은 작업 완료까지 대기 |
| `PREVIEW_UNAVAILABLE` | 409 | 이 녹음에서 미리보기 중단, 재시도하지 않음 |
| `BUSY` | 429 | `Retry-After: 2` 이상 대기 |
| `INPUT_TIMEOUT` | 408 | 전송 재시도 |
| `SUMMARY_TRUNCATED` | 502 | 입력을 줄여 재시도, 불완전 결과 미반영 |
| `INVALID_MODEL_OUTPUT` | 502 | 잘못된 결과 미반영 후 제한된 재시도/검토 |
| `STT_UNAVAILABLE`, `SUMMARY_UNAVAILABLE` | 503 | PC에 보관한 작업 재시도 |

WebSocket에서는 같은 error JSON 후 닫습니다. 혼잡은 4429, 인증 오류는 4401, 나머지 요청 오류는 4400, 서버 오류는 1011 close code를 사용합니다. 클라이언트는 error JSON의 code를 우선합니다.

## 동시 실행과 종료

STT wrapper 한 개가 최대 2개, summary wrapper 한 개가 최대 1개의 실행 슬롯을 소유합니다. 모든 회의·미리보기·복구 요청에 같은 제한을 적용합니다. `/v1/stt/live` 실시간 자막 연결은 이 슬롯을 쓰지 않고 별도 상한 `REALTIME_MAX_SESSIONS`(기본 2)를 따릅니다. 따라서 외부 Realtime API에는 최대 `REALTIME_MAX_SESSIONS`개의 실시간 연결과, Audio 실패 시 Realtime으로 전환한 확정 작업 2개가 동시에 열릴 수 있습니다. server-side queue나 결과 cache는 없습니다. 동일 STT `job_id`는 generation이 증가해도 기존 실행 종료 전에는 거절합니다. 요약의 동일 `request_id`도 실행 중 중복을 거절합니다.

`/v1/stt`와 요약에서 연결 종료는 원격 추론 종료를 뜻하지 않습니다. 이미 시작한 유한한 작업은 자신의 슬롯을 유지한 채 끝나며 전달할 곳이 없는 결과는 버립니다. 실시간 자막 연결은 결과를 받을 곳이 없으면 쓸모가 없으므로, 클라이언트가 끊으면 외부 Realtime 세션을 즉시 닫고 슬롯을 반환합니다. 클라이언트가 재시도할 때 혼잡하면 기다립니다. 원격 STT는 wrapper가 지정된 Whisper API로 요청합니다. 로컬 vLLM 모드의 summary wrapper는 컨테이너 PID 1로 vLLM 자식 프로세스를 소유합니다. 이 모드에서 vLLM HTTP transport/상태 오류나 프로세스 crash 시 wrapper가 종료되고 전체 PID namespace가 사라진 다음 Docker가 컨테이너를 재시작합니다. 이 요청은 연결 중단으로 끝나며 PC가 재시도합니다. 정상 응답의 형식·근거 검증 실패는 컨테이너 재시작 없이 오류를 반환합니다. 중간 gateway 재시작은 backend 슬롯에 영향을 주지 않습니다.

운영에서는 worker 1개, STT/summary replica 1개를 유지합니다. 로컬 vLLM 모드는 제공한 PID 1 entrypoint로 모델과 admission registry의 수명을 함께 관리합니다. 외부 LLM 모드는 모델 프로세스 수명을 관리하지 않으며 API 오류 후 다음 요청에서 다시 연결합니다. 이 모드의 슬롯은 wrapper가 보내는 요청 수를 제한하며, timeout·wrapper 재시작 뒤에도 외부 서버에 남은 추론의 전역 동시 실행 수는 외부 서비스가 관리해야 합니다. 프로세스 재시작 후 원래 결과를 복구하는 책임은 PC의 SQLite 작업 큐에 있습니다.

운영 배포 및 GPU 합격 검증은 [배포 문서](../../deploy/README.md), 현재 실행한 시험 범위는 [검증 기록](docs/verification.md)을 참고하세요.
