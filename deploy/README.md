# 서버 배포

`compose.yaml`은 외부 Whisper와 로컬 GPU vLLM을 사용하는 Linux NVIDIA Docker 호스트용 구성입니다. `compose.cpu.yaml`은 Whisper와 LLM을 모두 외부 API에 연결하므로 GPU, CUDA, NVIDIA Container Toolkit, 로컬 모델 파일 없이 실행할 수 있습니다. 두 구성 모두 TLS gateway, FastAPI gateway, STT wrapper, summary wrapper로 구성됩니다. PostgreSQL, Redis, worker queue, 회의 데이터 volume은 없습니다. 외부에 열리는 포트는 기본 TLS 443뿐입니다.

현재 CPU 개발 환경에서 mock API와 gateway 전달은 검증했습니다. Docker CLI와 목표 GPU가 없어 이 Compose의 image build, CUDA 초기화, Qwen3 FP8 인식 품질·성능은 실행 검증하지 않았습니다. 아래 버전은 설치 기준 후보이며 RTX 5070 Ti에서 동시 STT 2개+요약 1개 합격을 뜻하지 않습니다.

## 서버 이미지 빌드

Docker Compose가 설치된 환경에서 프로젝트 루트를 기준으로 실행합니다. 기본값은 외부 Whisper와 LLM을 사용하는 CPU 구성입니다.

| 구성 | Linux 또는 Git Bash | Windows PowerShell |
|---|---|---|
| CPU · 외부 Whisper와 LLM | `sh deploy/build-images.sh` | `.\deploy\build-images.ps1` |
| GPU · 외부 Whisper와 로컬 vLLM | `sh deploy/build-images.sh gpu` | `.\deploy\build-images.ps1 gpu` |
| 개발용 모의 서버 | `sh deploy/build-images.sh mock` | `.\deploy\build-images.ps1 mock` |

CPU와 GPU 구성에서는 `gateway`, `stt`, `summary` 이미지를 빌드합니다. TLS 프록시는 실행 시 기존 Nginx 이미지를 사용합니다. 스크립트는 빌드까지만 수행합니다. 기본 이미지를 다시 확인하고 캐시 없이 빌드하려면 셸에서는 `--pull --no-cache`, PowerShell에서는 `-Pull -NoCache`를 덧붙입니다.

CPU는 `deploy/.env.cpu`, GPU는 `deploy/.env`를 사용합니다. 파일이 없으면 빌드에 한해 해당 `.example` 파일을 사용합니다. 빌드 후 아래 설명에 따라 실제 설정과 키, TLS 인증서를 준비하세요. 같은 Docker 호스트에서 빌드한 CPU 이미지는 다음 명령으로 실행합니다.

```sh
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml up -d --no-build
```

## GPU 없이 외부 Whisper와 LLM 사용

프로젝트 루트에서 `deploy/.env.cpu.example`을 `deploy/.env.cpu`로 복사하고 다음 값을 입력합니다.

| 설정 | 값 |
|---|---|
| `WHISPER_BASE_URL` | OpenAI 호환 Whisper API의 기본 URL |
| `WHISPER_MODEL` | Whisper 서버에 등록된 모델 이름 |
| `LLM_BASE_URL` | OpenAI 호환 Chat Completions API의 기본 URL |
| `LLM_MODEL` | LLM 서버에 등록된 모델 이름 |
| `LLM_TOKENIZE` | 기본 `0`. 외부 vLLM의 `/tokenize`를 사용하려면 `1` |
| `MEETIVE_TLS_PORT` | 기본 `443`. 같은 호스트에 기존 스택이 있으면 다른 포트 지정 |
| `MEETIVE_DASHBOARD_USER` | 대시보드에 로그인할 관리자 아이디 |

두 API URL 모두 끝의 `/v1`을 허용하며 프록시의 경로 접두사도 유지합니다. 같은 Docker 호스트에서 실행 중인 서버는 `http://host.docker.internal:포트`로 지정할 수 있습니다. 컨테이너의 `localhost`는 해당 컨테이너 자체이므로 사용하지 않습니다. 외부 서비스는 Docker 컨테이너에서 접근 가능한 인터페이스에 바인딩되어 있어야 합니다.

`deploy/secrets`에 아래 파일을 만들고 `deploy/tls/server.crt`, `deploy/tls/server.key`에 TLS 인증서를 배치합니다. 클라이언트·내부 키는 서로 다른 16자 이상의 키를 사용합니다. Whisper/LLM 인증이 없다면 해당 키 파일은 빈 파일로 만듭니다. Linux에서 secret 파일은 API UID `10001:10001`, TLS 파일은 Nginx UID `101:101`이 읽을 수 있어야 합니다.

- `client_keys.txt`: 데스크톱 앱에 입력할 Meetive API 키, 클라이언트별 한 줄
- `internal_key.txt`: gateway와 wrapper 사이의 인증 키
- `whisper_key.txt`: 외부 Whisper API 키
- `llm_key.txt`: 외부 LLM API 키
- `dashboard_password.txt`: 대시보드 로그인 비밀번호, 최소 16자

```sh
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml config --quiet
docker compose --env-file deploy/.env.cpu -f deploy/compose.cpu.yaml up -d --build
```

`compose.cpu.yaml`은 단독 실행 파일이며 `compose.yaml`과 합칠 필요가 없습니다. 세 Python 서비스는 경량 `Dockerfile`로 빌드하고 STT·summary만 외부 추론 네트워크로 나갈 수 있습니다. 데스크톱 앱에는 기존처럼 Meetive HTTPS 주소와 `client_keys.txt`의 키를 입력합니다.

LLM은 `/v1/chat/completions`, `response_format.type=json_schema`, `max_tokens`와 일반 Chat Completions 응답을 지원해야 합니다. 기본 모드는 `/tokenize`와 vLLM 전용 chat template 옵션을 요청하지 않습니다. 입력 토큰 상한은 외부 LLM이 판정하고 context 초과 응답은 Meetive의 입력 분할 오류로 변환합니다. `/tokenize`를 지원하는 vLLM이라면 `LLM_TOKENIZE=1`로 기존 6,000-token 사전 검사를 켤 수 있습니다. 출력 상한은 1,024 tokens이며 원문 근거·revision·수동 잠금 검증은 동일하게 적용됩니다.

외부 모드의 `/health/ready`는 wrapper의 연결 설정과 요청 수신 준비 상태입니다. 실제 Whisper·LLM의 가용성, 모델 호환성은 합성 음성과 시험 요약으로 확인합니다. 외부 API 오류 후 다음 작업에서 다시 연결하며, wrapper는 외부 모델 프로세스를 시작하거나 종료하지 않습니다. 외부 서비스의 추론 동시 실행 상한과 입력 보관 정책은 해당 서비스가 관리합니다.

## 서버 상태 대시보드

배포 후 `https://서버주소/dashboard`에서 상태를 확인합니다. 포트를 바꿨다면 `https://서버주소:포트/dashboard`를 사용합니다. 서버 루트 주소도 이 페이지로 이동합니다. `.env` 또는 `.env.cpu`의 `MEETIVE_DASHBOARD_USER`와 `secrets/dashboard_password.txt`에 설정한 아이디·비밀번호로 로그인하면 Whisper·LLM 설정과 준비 상태, 현재 요청/동시 실행 상한, 완료·실패·혼잡·중복 건수, 처리 시간과 최근 오류 코드를 5초마다 확인할 수 있습니다. 비밀번호는 최소 16자이며 데스크톱 앱 API 키와 별도로 사용합니다.

GPU 구성과 GPU 없는 구성에서 같은 페이지를 사용합니다. 화면 파일은 gateway가 제공하고 인증된 `/v1/status`가 두 wrapper의 상태를 모읍니다. 이 기능을 추가하는 업데이트는 gateway·STT·summary 이미지와 Nginx 설정을 함께 적용합니다. 기존 Compose 실행 명령에 `up -d --build`를 사용해 재배포합니다.

로그인은 12시간 브라우저 세션으로 유지되고 로그아웃이나 gateway 재시작 시 무효화됩니다. 로그인 세션으로는 추론 API를 호출할 수 없습니다. 외부 API의 `연결 설정 완료`는 실시간 연결 시험 결과가 아닙니다. 대시보드는 별도 추론을 호출하지 않고 최근 실제 요청의 성공/실패와 완료 시각을 보여줍니다. 통계는 서비스 재시작 시 초기화되며 회의 내용은 저장하지 않습니다. 상세 집계 기준은 [서버 대시보드 문서](../services/server/README.md#서버-대시보드)를 참고하세요.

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
| Nginx | request/response buffering off, cache/store off, proxy temp file off, 요청 body 최대 1 MiB. 필요한 temp 경로는 `/tmp` tmpfs |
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
