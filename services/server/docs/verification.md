# 서버 검증 기록

## 2026-12-21 Meetive 서버 경유 실시간 자막과 확정 녹취록

Linux에서 서버 테스트 94건, 데스크톱 테스트 205건이 통과했습니다. Windows 네이티브 VAD 시험 2건은 건너뛰었습니다. 일반 임시 디렉터리에서 60초 WAV 회전 복구 시험이 한 차례 20초 제한을 넘겼고 같은 경로에서 개별 재실행 시 통과했습니다. 전체 데스크톱 재시험에는 `TMPDIR=/dev/shm`을 사용했습니다. TypeScript 타입 검사와 앱 빌드도 통과했습니다.

서버 시험은 모의 vLLM 및 OpenAI Realtime 세션, Audio 요청 옵션 거절, Realtime 단독 재전사, 양쪽 실패, 게이트웨이 중계, 인증 및 PCM 검증을 포함합니다. CPU와 GPU의 Compose 설정에서 각 단독 모드와 병행 모드를 확인했습니다. 빌드한 데스크톱 작업 프로세스와 CPU Docker 이미지에 합성 PCM을 입력하고 모의 API를 연결해 Audio 성공 시 Audio 결과, 실패 시 Realtime 결과가 각각 한 번만 저장되는 것을 확인했습니다.

운영 서버에는 배포하지 않았습니다. 실제 외부 모델과의 호환성, 자막 지연, 한국어 인식 품질, GPU 실행 성능은 이 시험에 포함하지 않았습니다.

## 2026-12-13: 대시보드 아이디·비밀번호 로그인

대시보드 전용 계정과 12시간 서버 세션을 추가했습니다. `GET /v1/status`는 기존 Bearer 키 또는 대시보드 세션을 받으며, 다른 추론 API는 기존 Bearer 키만 받습니다. 로그인은 길이 제한을 둔 JSON 요청과 같은 출처의 전용 헤더만 받고, 접속 IP별 로그인 실패 5회/분 제한을 적용합니다. 운영 Compose 두 버전은 gateway에 `dashboard_password.txt` secret을 마운트하고 `MEETIVE_DASHBOARD_USER`를 전달합니다.

Windows 개발 호스트의 `.venv/Scripts/python.exe -m pytest -q`: **84 passed, 1 warning**. `tests/test_dashboard_auth.py`와 기존 대시보드 테스트에서 로그인·실패 제한·세션 해제와 재시작·쿠키 속성·출처 검증·비밀번호 secret 파일 로드·API 권한 범위를 확인했습니다. warning은 기존 Starlette TestClient의 httpx 사용에 관한 deprecation입니다. `node tools/dashboard-e2e.mjs`는 로컬 Uvicorn과 Edge에서 잘못된 비밀번호, 로그인, 새로고침 후 세션 복원, 5초 자동 갱신, 로그아웃 후 세션 소멸 및 390px 모바일 화면을 통과했습니다. 운영 TLS와 실제 Docker Compose 실행은 현재 호스트에 Docker CLI가 없어 별도로 검증해야 합니다.

## 2026-12-09: 서버 대시보드

Windows 개발 호스트에서 `.venv/Scripts/python.exe -m pytest -q`: **76 passed, 1 warning**. 대시보드 정적 파일과 인증, 추론 성공·실패·처리 시간, 실행 중 슬롯과 혼잡·중복 거절, 외부 API의 설정 준비 상태, 역할별 준비 상태, backend 일부 장애 및 응답 크기 제한을 검증했습니다. 상태 응답에서 키·회의 내용·요청 ID·원래 오류 메시지를 제외하고, gateway가 실제 TCP를 통해 두 서비스의 처리 통계를 가져오는 것도 확인했습니다. warning은 기존 Starlette TestClient의 httpx 사용에 관한 deprecation입니다.

`node tools/dashboard-e2e.mjs`: **passed**. 로컬 Uvicorn 모의 서버와 헤드리스 Edge에서 잘못된 키 거절, 로그인, 실제 모의 요약 이후 5초 자동 갱신, 외부 API 설정/실패 표시, 일부 서비스 장애, 갱신 실패와 복구, 안전한 문자열 표시, 연결 해제와 브라우저 저장소 미사용을 확인했습니다. 1440px 데스크톱과 390px 모바일 화면을 캡처하여 배치를 확인했으며 페이지의 가로 넘침, JavaScript·CSP 오류가 없었습니다. 외부 API 장애 상태는 브라우저 응답 fixture로 검증했습니다.

격리된 setuptools 빌드로 wheel 생성을 완료하고 `dashboard.py` 및 HTML·CSS·JS 파일의 포함을 확인했습니다. Docker CLI가 없어 컨테이너 재빌드와 Nginx TLS를 통한 실제 접속은 실행하지 않았습니다. 기존 외부 Whisper/LLM 서버도 호출하지 않았습니다.

## 2026-12-09: GPU 없는 Compose와 외부 LLM

Windows 개발 호스트에서 `.venv/Scripts/python.exe -m pytest -q`: **64 passed, 1 warning**. 외부 LLM의 URL 접두사·모델·인증·JSON schema 전달, tokenizer 선택, context 초과 입력 분할, 연결 장애 후 복구와 외부 Whisper/LLM을 함께 사용하는 HTTP·WebSocket 경로를 검증했습니다. 통합 시험에서는 로컬 Whisper 모델 로드 및 vLLM 프로세스 시작 시 실패하도록 설정하여 외부 모드가 두 경로를 호출하지 않는 것도 확인했습니다. warning은 기존 Starlette TestClient의 httpx 사용에 관한 deprecation입니다.

`deploy/compose.cpu.yaml`을 YAML 파서로 읽고 GPU 예약·장치·모델 마운트가 없으며 Python 서비스가 경량 Dockerfile을 사용하고 STT·summary에 외부 네트워크가 연결되는 것을 검사했습니다. Docker Compose 자체의 config/build/up 및 실제 외부 Whisper/LLM 서버 연결은 실행하지 않았습니다.

## 2026-12-03: 원격 Whisper 연결

Windows 개발 호스트에서 `.venv/Scripts/python.exe -m pytest -q`를 실행해 **53 passed, 1 warning**을 확인했습니다. 새 테스트는 OpenAI 호환 Whisper 요청의 WAV·인증·모델 전달, segment 소유 범위 변환, plain JSON 대체, 상위 서버 오류의 비공개 처리, STT 역할의 원격 어댑터 선택과 URL 검증, WebSocket에서 Whisper 응답까지의 경로를 다룹니다. warning은 기존 Starlette TestClient의 httpx 사용에 관한 deprecation입니다. 실제 외부 Whisper 서비스, Docker Compose 네트워크 및 배포 호스트의 GPU 성능은 이 시험에 포함되지 않았습니다.

2026-10-10, Windows 개발 호스트, Python 3.14.3에서 실행했습니다. 프로덕션 Docker 기반 Python은 3.12이며 별도 실행 검증이 필요합니다.

## 실행 완료

`services/server`에서 `.venv/Scripts/python.exe -m pytest -q`: **37 passed**. 같은 venv에서 `python -m pip check`: **No broken requirements found**.

- HTTP/WS 인증, 잘못된 키와 요청 본문을 노출하지 않는 오류
- role별 `/health/live` 및 `/health/ready` 200/503 구분, gateway의 backend 준비 상태 전달, capability의 revision·입력/출력 상한
- 절대 sample 좌표와 소유 구간, 22초 입력 상한, PCM 길이/정렬/음원 형식 검증
- 2 STT/1 summary admission, duplicate 요청 거절, Retry-After
- 연결 종료 후 슬롯 유지, generation을 증가시켜 재시도해도 실행 중 같은 STT job 거절
- 무음 mock 결과와 명시적인 mock 모델 식별
- mock API로 원문 revision 수정 후 기존 fixture 항목 update/최신 근거 반영
- faster-whisper adapter의 NumPy 정규화, word midpoint 소유권, 경계 검토 표시 (엔진 mock)
- 소유 경계로 자르기 전 전체 모델 문장·공백을 `raw_segments`로 보존, 입력 범위 timestamp 제한, gateway 전달 및 잘못된 원래 범위 거절
- 실제 tokenizer 계약을 이용한 6,000-token 상한 판정 (HTTP mock)
- 잘린 LLM 응답, 잘못된 JSON/추가 필드, 허위/구 revision 근거, 잠긴 항목 수정 거절
- 원문 수정 후 `prior_segments`로 과거 근거를 읽어 기존 항목을 정정하되, 출력 evidence에 과거 revision을 쓰는 경우 거절
- 실제 loopback TCP에서 Uvicorn gateway → backend HTTP/WS 전달. 22초 PCM을 여러 binary frame으로 전송하고 결과의 절대 좌표/세대 일치 확인
- 실제 summary wrapper의 PID 1 실행 조건 및 vLLM transport 실패 시 컨테이너 전체 재시작을 요청하는 분기 (프로세스 mock)

Starlette TestClient의 httpx 사용에 관한 deprecation warning 1건이 있습니다. 시험 실패는 아니며 별도 실제 TCP 통합 시험도 통과했습니다.

## 실행하지 못한 항목

- Docker CLI가 없어 Compose 실제 image build/run/TLS handshake 및 컨테이너 무저장 감사는 실행하지 않았습니다.
- CUDA/RTX 5070 Ti, faster-whisper 실제 모델, vLLM Qwen3 FP8 실제 모델 실행과 동시 부하 성능은 검증하지 않았습니다.
- mock 시험은 한국어 인식 정확도, 요약의 사실성, 실시간 지연을 증명하지 않습니다.

Python 직접 의존성은 PyPI에서 존재하는 버전을 확인하고 고정했습니다. vLLM 0.31.0의 배포 메타데이터가 FastAPI `<0.137.0`을 요구하여 서버는 FastAPI 0.136.3을 사용합니다. 이미지 태그·모델 snapshot·GPU backend의 통합 검증은 배포 호스트에 남아 있습니다.
