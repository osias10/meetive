# 서버 배포

기본 CPU 구성인 [compose.cpu.yaml](compose.cpu.yaml)은 `server` 컨테이너 하나에서 API, 대시보드, 음성 인식과 요약을 처리합니다. 음성 인식과 요약은 외부 API를 사용합니다. 음성 인식은 Audio, Realtime 중 하나만 사용하거나 두 방식을 병행할 수 있습니다. 기본 수신 주소는 `127.0.0.1:8000`이며 호스트의 리버스 프록시가 HTTPS와 WSS를 처리합니다.

[compose.yaml](compose.yaml)은 외부 Whisper와 로컬 GPU vLLM을 사용하는 Linux NVIDIA Docker 호스트용입니다. TLS 프록시, gateway, STT, summary를 별도 컨테이너로 실행하고 TLS 443 포트를 엽니다. 두 구성 모두 회의 데이터를 저장하는 볼륨이 없습니다.

CPU 단일 컨테이너는 모의 외부 API로 검증했습니다. 실제 외부 서비스와 GPU 구성의 CUDA 초기화, Qwen3 FP8 인식 품질·성능은 별도 검증이 필요합니다.

## 서버 이미지 빌드

Docker Compose가 설치된 환경에서 프로젝트 루트를 기준으로 실행합니다. 기본값은 외부 Whisper와 LLM을 사용하는 CPU 구성입니다.

| 구성 | Linux 또는 Git Bash | Windows PowerShell |
|---|---|---|
| CPU · 외부 Whisper와 LLM | `sh deploy/build-images.sh` | `.\deploy\build-images.ps1` |
| GPU · 외부 Whisper와 로컬 vLLM | `sh deploy/build-images.sh gpu` | `.\deploy\build-images.ps1 gpu` |
| 개발용 모의 서버 | `sh deploy/build-images.sh mock` | `.\deploy\build-images.ps1 mock` |

CPU 구성은 `meetive-inference-cpu-server:latest` 이미지 하나를 빌드합니다. GPU 구성은 `gateway`, `stt`, `summary` 이미지를 빌드하고 실행 시 기존 Nginx 이미지를 사용합니다. 스크립트는 빌드까지만 수행합니다. 기본 이미지를 다시 확인하고 캐시 없이 빌드하려면 셸에서는 `--pull --no-cache`, PowerShell에서는 `-Pull -NoCache`를 덧붙입니다.

CPU는 `deploy/.env.cpu`, GPU는 `deploy/.env`를 사용합니다. 파일이 없으면 빌드에 한해 해당 `.example` 파일을 사용합니다. 빌드 후 아래 설명에 따라 실제 설정과 키를 준비하고 HTTPS를 구성하세요. 같은 Docker 호스트에서 빌드한 CPU 이미지는 다음 명령으로 실행합니다.

```sh
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml up -d --no-build
```

## GPU 없이 외부 Whisper와 LLM 사용

프로젝트 루트에서 `deploy/.env.cpu.example`을 `deploy/.env.cpu`로 복사하고 다음 값을 입력합니다.

| 설정 | 값 |
|---|---|
| `WHISPER_BASE_URL` | Audio API 기본 URL. Realtime만 쓸 때는 비워 둡니다. |
| `WHISPER_FORMAT` | 기본 `auto`. RLLM의 Wyoming 연결에는 `json`을 권장합니다. |
| `WHISPER_FALLBACK_TIMEOUT` | 두 경로를 함께 쓸 때 Audio 응답을 기다리는 초. 넘으면 Realtime 결과를 씁니다. 기본 `30`, 범위 5~85 |
| `REALTIME_MODEL` | 실시간 전사 모델 ID. 비어 있으면 Audio만 사용합니다. |
| `REALTIME_PROTOCOL` | RLLM 및 vLLM은 `vllm`, OpenAI 전사 세션은 `openai` |
| `REALTIME_BASE_URL` | HTTP(S) 기본 URL. 생략하면 Audio 주소를 공유합니다. |
| `REALTIME_KEY_FILE` | Compose 파일 기준으로 별도 키 파일을 지정합니다. 예를 들어 `./secrets/realtime_key.txt`를 사용합니다. |
| `REALTIME_MAX_SESSIONS` | 동시에 열 수 있는 실시간 자막 연결 수. 녹음 중인 PC당 하나를 씁니다. 기본 `2`, 범위 1~64 |
| `WHISPER_MODEL` | Whisper 서버에 등록된 모델 이름 |
| `LLM_BASE_URL` | OpenAI 호환 Chat Completions API의 기본 URL |
| `LLM_MODEL` | LLM 서버에 등록된 모델 이름 |
| `LLM_TOKENIZE` | 기본 `0`. 외부 vLLM의 `/tokenize`를 사용하려면 `1` |
| `LLM_MAX_TOKENS` | 요약 요청당 최대 출력 토큰 수. 기본 `1024` |
| `LLM_MAX_INPUT_TOKENS` | 토큰 사전 검사 시 입력 상한. 기본 `6000` |
| `LLM_CONTEXT_TOKENS` | 입력과 출력에 할당할 수 있는 전체 토큰 수. 기본 `8192` |
| `MEETIVE_HTTP_PORT` | 호스트의 `127.0.0.1`에 연결할 HTTP 포트. 기본값은 `8000` |
| `MEETIVE_DASHBOARD_USER` | 대시보드에 로그인할 관리자 아이디 |

각 API URL은 끝의 `/v1`을 허용하며 프록시의 경로 접두사도 유지합니다. 같은 Docker 호스트에서 실행 중인 서버는 `http://host.docker.internal:포트`로 지정할 수 있습니다. 컨테이너의 `localhost`는 해당 컨테이너 자체이므로 사용하지 않습니다. 외부 서비스는 Docker 컨테이너에서 접근 가능한 인터페이스에 바인딩되어 있어야 합니다.

`deploy/secrets`에 아래 파일을 만들고 컨테이너 UID/GID `10001:10001`이 읽을 수 있도록 설정합니다. 클라이언트 키는 각각 16자 이상이어야 합니다. Whisper나 LLM에 인증이 필요 없으면 해당 키 파일은 빈 파일로 만듭니다.

- `client_keys.txt`: 데스크톱 앱에 입력할 Meetive API 키, 클라이언트별 한 줄
- `whisper_key.txt`: 외부 Whisper API 키
- `llm_key.txt`: 외부 LLM API 키
- `dashboard_password.txt`: 대시보드 로그인 비밀번호, 최소 16자

```sh
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml config --quiet
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml up -d --build
```

기존 CPU 구성에서 전환할 때는 `MEETIVE_TLS_PORT` 대신 `MEETIVE_HTTP_PORT`를 설정하고, 처음 한 번은 위 `up` 명령에 `--remove-orphans`를 추가해 이전 프로젝트의 `tls`, `gateway`, `stt`, `summary` 컨테이너를 정리합니다. CPU 구성에는 `internal_key.txt`와 `deploy/tls`가 필요 없습니다.

**외부 접속**을 위해 호스트의 리버스 프록시에 인증서를 설정하고 `/`, `/dashboard`, `/dashboard/*`, `/v1/*`를 `http://127.0.0.1:8000`으로 전달합니다. 포트를 변경했다면 프록시에도 반영합니다. `/v1/stt`와 `/v1/stt/live` 모두 WebSocket 업그레이드를 지원해야 합니다. 원래 `Host` 헤더를 포트까지 유지하고 `X-Real-IP`는 프록시가 확인한 클라이언트 주소로 덮어씁니다. 요청·응답 버퍼링, 캐시, 본문 로깅을 끄고 `/health` 경로는 외부에 노출하지 않습니다. 데스크톱 앱에는 프록시의 HTTPS 주소와 `client_keys.txt`의 키를 입력합니다.

### 요약 토큰 상한

Meetive 서버는 `LLM_MAX_TOKENS`를 `/v1/chat/completions` 요청의 `max_tokens`로 전달합니다. 세 설정은 양의 정수로 입력합니다. `LLM_MAX_INPUT_TOKENS + LLM_MAX_TOKENS`가 `LLM_CONTEXT_TOKENS`를 초과하면 서버가 시작되지 않습니다. 기본 입력과 컨텍스트를 유지할 경우 출력을 `2048`로 늘릴 수 있습니다.

외부 LLM은 `response_format.type=json_schema`와 일반 Chat Completions 응답을 지원해야 합니다. 외부 모델의 실제 컨텍스트 한도는 해당 서버에서 결정하므로 모델이 지원하는 범위로 설정하세요. `LLM_TOKENIZE=1`이면 외부 vLLM의 `/tokenize`로 입력 상한을 검사합니다. 기본값 `0`에서는 외부 API의 컨텍스트 초과 응답을 입력 분할 오류로 변환합니다. 로컬 GPU 구성에서는 입력을 항상 검사하며 `LLM_CONTEXT_TOKENS`가 vLLM의 `--max-model-len`으로 적용됩니다.

설정 변경 후 해당 Compose 파일과 환경 파일로 `up -d --no-build`를 실행해 컨테이너를 재생성합니다. 서버를 처음 업데이트할 때만 이미지를 다시 빌드합니다. 인증된 `GET /v1/capabilities`에서 `summary_output_max_tokens`, `input_max_tokens`, `summary_context_max_tokens`를 확인할 수 있습니다.

CPU 구성은 회의 내용이 남지 않도록 컨테이너 로그를 끕니다. 서버가 시작하지 않고 바로 종료되면 `docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml run --rm --no-deps server`로 설정 오류 메시지를 확인합니다. 예를 들어 `WHISPER_BASE_URL`과 `REALTIME_MODEL`이 모두 비어 있으면 `Configure WHISPER_BASE_URL or REALTIME_MODEL` 오류와 함께 시작하지 않습니다. 이 명령은 포트를 열지 않고 잘못된 설정에서는 바로 종료합니다. 설정이 올바르면 서버가 실행된 상태로 남으므로 `Ctrl+C`로 종료합니다.

외부 모드의 `/health/ready`는 wrapper의 연결 설정과 요청 수신 준비 상태입니다. 실제 Whisper·LLM의 가용성, 모델 호환성은 합성 음성과 시험 요약으로 확인합니다. 외부 API 오류 후 다음 작업에서 다시 연결하며, wrapper는 외부 모델 프로세스를 시작하거나 종료하지 않습니다. 외부 서비스의 추론 동시 실행 상한과 입력 보관 정책은 해당 서비스가 관리합니다.

### 음성 인식 경로 선택

데스크톱에서 **서버에서 인식**을 선택합니다. 외부 API 주소와 키는 Meetive 서버에만 설정합니다. 다음은 [설계 및 장애 시 동작](../docs/stt-routing.md)에 따른 구성 예시입니다.

| 구성 | 설정 |
|---|---|
| Audio만 사용 | 기존 `WHISPER_BASE_URL`, `WHISPER_MODEL`을 유지하고 `REALTIME_MODEL`은 비워 둡니다. |
| 두 경로 병행 | Audio 설정에 `REALTIME_MODEL`을 추가합니다. RLLM에서 실시간 전사를 지원하는 모델의 공개 ID를 사용합니다. |
| Realtime만 사용 | `WHISPER_BASE_URL`을 비우고 `REALTIME_BASE_URL`, `REALTIME_MODEL`, `REALTIME_PROTOCOL`과 필요한 키 파일을 지정합니다. Compose 마운트를 위해 빈 `whisper_key.txt`를 유지합니다. |

`REALTIME_PROTOCOL=openai`에는 말하는 동안 결과를 보내는 `gpt-live-transcribe` 계열 모델을 권장합니다. `gpt-4o-transcribe`처럼 구간이 끝난 뒤에만 결과를 보내는 모델이면 Audio가 있을 때 기존 2초 미리보기로 자막을 대신하고, Realtime만 쓰면 구간이 확정된 뒤에 문장이 표시됩니다.

실시간 자막 연결은 확정 작업의 동시 실행 상한 2와 별도로 계산합니다. 상한을 넘은 PC는 실시간 자막 없이 녹음하고 확정 녹취록은 정상적으로 만듭니다. Realtime만 쓰는 서버는 구간마다 새 세션을 여는 2초 미리보기 요청을 받지 않습니다.

`REALTIME_BASE_URL`과 `REALTIME_KEY_FILE`을 모두 생략하면 Whisper 주소와 키를 공유합니다. 주소를 따로 입력하면 해당 서버로 Whisper 키를 보내지 않습니다. 별도 서버에 인증이 필요하면 `REALTIME_KEY_FILE`도 입력하세요. WebSocket 경로와 쿼리는 서버가 자동으로 붙입니다. Compose 없이 실행할 때는 `REALTIME_API_KEY_FILE` 또는 `REALTIME_API_KEY`로 키를 전달할 수 있습니다.

두 경로를 켜면 같은 음성이 양쪽으로 전송될 수 있습니다. 중간 자막은 화면에만 표시하고 확정 녹취록은 Audio 응답을 우선합니다. 설정 변경 후 서버를 재생성하고 새 데스크톱 앱에서 연결 확인을 실행합니다. 표시되는 경로는 설정 상태이며 실제 모델 연결은 시험 녹음으로 확인합니다. 구버전 앱도 기존 전사 경로를 쓸 수 있지만 실시간 자막은 업데이트된 앱이 필요합니다.

## 서버 상태 대시보드

배포 후 `https://서버주소/dashboard`에서 상태를 확인합니다. 포트를 바꿨다면 `https://서버주소:포트/dashboard`를 사용합니다. 서버 루트 주소도 이 페이지로 이동합니다. `.env` 또는 `.env.cpu`의 `MEETIVE_DASHBOARD_USER`와 `secrets/dashboard_password.txt`에 설정한 아이디·비밀번호로 로그인하면 Whisper·LLM 설정과 준비 상태, 현재 요청/동시 실행 상한, 완료·실패·혼잡·중복 건수, 처리 시간과 최근 오류 코드를 5초마다 확인할 수 있습니다. 비밀번호는 최소 16자이며 데스크톱 앱 API 키와 별도로 사용합니다.

CPU 구성은 `MEETIVE_ROLE=all`인 서버가 두 기능의 상태를 직접 제공합니다. GPU 구성은 gateway가 두 wrapper의 상태를 모읍니다. 두 구성 모두 인증된 `/v1/status`를 사용합니다.

로그인은 12시간 브라우저 세션으로 유지되고 로그아웃하거나 대시보드를 제공하는 서버를 재시작하면 무효화됩니다. 로그인 세션으로는 추론 API를 호출할 수 없습니다. 외부 API의 `연결 설정 완료`는 실시간 연결 시험 결과가 아닙니다. 대시보드는 별도 추론을 호출하지 않고 최근 실제 요청의 성공/실패와 완료 시각을 보여줍니다. 통계는 서비스 재시작 시 초기화되며 회의 내용은 저장하지 않습니다. 상세 집계 기준은 [서버 대시보드 문서](../services/server/README.md#서버-대시보드)를 참고하세요.

## 로컬 GPU vLLM 구성 설치

1. Linux 호스트에 대상 GPU용 NVIDIA driver, Docker Engine/Compose, NVIDIA Container Toolkit을 준비합니다. 호스트 swap과 core/crash dump, 서비스 요청 본문을 수집하는 APM/proxy를 끕니다. 모델 파일만 사전에 내려받고 회의 데이터는 배포 디렉터리에 두지 않습니다.
2. `.env.example`을 `.env`로 복사하고 `WHISPER_BASE_URL`에 OpenAI 호환 `/v1/audio/transcriptions`를 제공하는 Whisper 서버의 기본 URL, `WHISPER_MODEL`에 그 서버의 모델 이름을 입력합니다. URL 끝의 `/v1`은 있어도 됩니다. STT 컨테이너는 모델을 띄우지 않고 이 주소로 음성을 전송합니다. 요약 모델의 절대 디렉터리와 정확한 commit revision도 입력합니다. 요약 모델 config/tokenizer/chat template/weights는 동일 snapshot을 사용합니다.
3. `secrets/client_keys.txt`에 클라이언트별 난수 키를 한 줄씩 작성하고 `internal_key.txt`, `vllm_key.txt`에 서로 다른 난수 키를 준비합니다. `whisper_key.txt`에는 Whisper 서버의 API 키를 넣습니다. 인증이 없는 서버라면 빈 파일로 둡니다. `secrets/dashboard_password.txt`에 16자 이상의 대시보드 비밀번호를 넣고 `.env`의 `MEETIVE_DASHBOARD_USER`에 아이디를 지정합니다. 개발 예제 키와 비밀번호를 운영에 사용하지 않습니다. TLS 인증서와 private key를 `tls/server.crt`, `tls/server.key`에 배치합니다. 인증서는 클라이언트가 신뢰하는 CA와 서버 hostname에 맞아야 합니다.
4. 컨테이너는 API UID/GID `10001:10001`, Nginx `101:101`로 실행합니다. Linux bind mount를 사용하는 Compose secret 원본은 해당 UID로 읽을 수 있어야 합니다. 예: secret 파일 owner `10001:10001`, mode `0400`; TLS key owner `101:101`, mode `0400`. 요약 모델 파일은 API UID가 읽고 디렉터리를 탐색할 수 있게 설정합니다. secret parent 디렉터리는 관리자만 접근하도록 보호합니다. Compose file secret의 uid/mode 재매핑에 의존하지 않습니다.
5. 프로젝트 루트에서 실행합니다.

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml config --quiet
docker compose --env-file deploy/.env -f deploy/compose.yaml build
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d
```

STT wrapper가 시작된 다음 summary가 시작하도록 순서를 정했습니다. Compose healthcheck는 `/health/ready`를 사용합니다. STT wrapper의 ready는 Whisper 주소가 설정되어 wrapper가 요청을 받을 수 있다는 뜻이며, 외부 Whisper의 가용성은 실제 합성 음성 요청으로 확인해야 합니다. gateway는 두 backend 준비 상태를 함께 검사합니다. `/health/live`는 모델 준비 여부와 별개인 생존 확인 경로입니다. summary의 첫 초기화는 시간이 걸릴 수 있습니다. 외부 `/v1/capabilities`에서 두 readiness와 음원/토큰 상한을 확인합니다. 원격 Whisper의 revision을 입력하지 않으면 `unknown`으로 표시됩니다. 로그 수집을 끈 설정이므로 운영 회의 대신 합성 fixture를 사용한 별도 검증 환경에서 연결 문제를 먼저 해결합니다.

컨테이너 base image tag와 Python 직접 의존성은 버전을 고정했습니다. 배포를 승인할 때 검증한 이미지 digest, 전체 설치 패키지 목록, 모델 commit와 파일 SHA-256, driver/CUDA/device 정보를 별도 릴리스 기록에 남기고 `.env`의 image 값을 `repository@sha256:...`로 바꿉니다. 현재 저장소에는 실제로 검증하지 않은 digest나 모델 commit을 만들어 넣지 않았습니다.

개발용 Docker mock은 GPU 없이 실행할 수 있습니다.

```sh
docker compose -f deploy/compose.mock.yaml up --build
```

이 구성은 `127.0.0.1:8000`에만 bind하며 개발 키를 사용합니다. Docker 없이 실행하는 PowerShell 명령은 [서버 README](../services/server/README.md)에 있습니다.

## 내용 무저장 구성

| 경로 | 구성 |
|---|---|
| 앱 | 제한된 JSON/PCM만 메모리로 수신. `UploadFile`, multipart, WAV 임시 파일 사용 안 함 |
| STT | 메모리에서 PCM을 WAV로 바꾸어 지정한 Whisper API로 전송. 외부 Whisper의 로그·보관 정책은 별도로 확인 |
| Nginx (GPU 구성) | request/response buffering off, cache/store off, proxy temp file off, 요청 body 최대 1 MiB. 필요한 temp 경로는 `/tmp` tmpfs |
| vLLM | request/output/delta/access logs, response store, usage stats, prefix cache off. stdout/stderr `/dev/null`, 모델 offline load |
| 컨테이너 | read-only root, `/tmp`와 `/run` tmpfs, core limit 0, Docker logging driver none. 회의 내용 host mount 없음 |
| 호스트 | swap/hibernation/core dump 및 외부 본문 로깅 금지. 모델·키·인증서만 보관 |

이 정책은 회의 내용을 의도적으로 영구 저장하지 않는다는 의미입니다. 요청 처리 중의 CPU/GPU 메모리와 임시 RAM 파일은 필요하며 Python/드라이버 메모리의 즉시 zeroization까지 보장하지 않습니다. Docker tmpfs는 호스트 swap 설정에 따라 디스크로 내려갈 수 있어 swap을 끄지 않은 호스트에서는 이 정책을 충족하지 않습니다. [Docker tmpfs 문서](https://docs.docker.com/engine/storage/tmpfs/)가 이 제한을 명시합니다.

프록시와 inference runtime을 바꾸면 body/temp/log 경로를 다시 확인해야 합니다. [Nginx proxy buffering 설정](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering), [FastAPI 파일 업로드의 spooled file 동작](https://fastapi.tiangolo.com/tutorial/request-files/), [vLLM 로그 CLI](https://docs.vllm.ai/en/stable/cli/serve/)를 기준으로 현재 구성을 작성했습니다. STT 음성과 용어 목록은 설정한 Whisper 서버로 전송합니다. `compose.cpu.yaml`에서는 요약 입력도 설정한 LLM 서버로 전송하므로 외부 서비스의 로그·보관 정책을 적용받습니다.

## 실제 GPU에서의 배포 합격 기록

개발 시험 통과와 모델 품질·실시간 성능 통과를 구분합니다. 승인에 필요한 실측표에는 fixture와 모델 식별자를 함께 남깁니다.

1. Whisper 서버의 한국어 인식, segment timestamp와 무저장 정책, Qwen3 FP8 실제 연산, JSON schema 응답을 확인합니다. OOM/지원되지 않는 연산 또는 수치 오류가 있으면 image/model 조합을 승인하지 않습니다.
2. 두 22초 음성 작업과 6,000-token 요약 요청을 동시에 반복합니다. STT p50/p95, 실시간 처리 비율, LLM 첫 결과/완료 지연, VRAM 최고치, 시간 경과에 따른 backlog 증가 여부를 기록합니다. 동시 실행 상한은 구현되어 있지만 연결한 Whisper 서버의 처리 속도 합격은 이 측정이 필요합니다. 현재 요약 `--gpu-memory-utilization 0.50`, context 8,192, output 1,024를 시작값으로 사용합니다.
3. 회의 용어·숫자·부정·보류·취소·담당자 미지정·기한 미지정을 포함한 한국어 평가셋으로 transcript 오차, 근거 일치, 결정/제안 혼동, 허위 담당자/기한을 평가합니다. 품질이 부족하면 UI에서 최종 승인 전 원문 확인 절차를 유지하고 모델/입력 단위부터 조정합니다.
4. 연결 끊김, 중복 job, gateway 재시작, STT/summary 컨테이너 강제 종료, vLLM 오류/timeout을 주입합니다. 슬롯 상한을 넘는 추론이 살아남지 않고 PC가 보유한 작업으로 복구하는지 확인합니다. 컨테이너 및 wrapper replica/worker를 늘리면 전역 상한이 깨지므로 그대로 유지합니다.
5. 유일한 합성 marker를 포함한 PCM/발언으로 정상/실패/과대입력/취소 요청을 보냅니다. container writable layer, host temp, Docker journal/log, crash dump, swap, 모델 volume에서 marker 또는 원본 음성 파일이 발견되지 않는지 검사합니다. 성능 시험과 무저장 검증은 실제 배포 호스트에서 수행해야 합니다.

고정된 품질 평가셋과 제품의 목표 지연 임계값이 확정되기 전에는 운영 합격으로 표시하지 않습니다. 현재 실행 완료한 항목은 [검증 기록](../services/server/docs/verification.md)에 한정됩니다.
