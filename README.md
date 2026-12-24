# Meetive

Windows에서 회의를 녹음하고 자막·회의록을 만드는 설치형 앱입니다. 회의마다 **서버에서 인식 / 이 PC에서 인식**을 선택합니다. 녹음·녹취록·수정 이력·승인본은 PC에 보관하며 자동으로 삭제하지 않습니다.

로컬 인식은 whisper.cpp로 CPU 또는 지원되는 GPU에서 실행합니다. 앱 사용자는 Python·CUDA·Vulkan SDK를 설치할 필요가 없습니다. GPU를 사용하려면 그래픽 드라이버가 Vulkan을 지원해야 합니다. 로컬 인식을 선택해도 자동 정리를 켜면 발언 텍스트가 서버로 전송됩니다. 로컬 인식과 자동 정리 끄기를 함께 선택하면 해당 회의의 내용은 서버로 전송하지 않습니다.

로컬 인식에는 Silero 음성 감지 모델이 함께 설치됩니다. 말소리가 없는 구간은 자막을 만들지 않고, 긴 앞뒤 무음은 인식 입력에서만 제외합니다. 원본 녹음의 무음과 중간 쉼은 그대로 보관합니다. 확정 자막은 더 넓은 후보 탐색을 사용하므로 PC에 따라 처리 시간이 늘 수 있습니다. 경계의 단어를 확실히 나누기 어려우면 발언을 보존하고 검토 표시를 붙입니다. 기존 Small 모델을 다시 다운로드할 필요는 없으며, 변경은 업데이트 후 처리하는 구간부터 적용됩니다. 이미 저장된 자막은 자동으로 변경하지 않습니다.

## 실행

빌드된 설치파일은 `release/Meetive Setup 0.1.1.exe`입니다. 서명 인증서가 없는 개발 릴리스입니다. 파일 해시와 포함된 엔진·모델 버전은 `release/release-manifest.json`에 기록했습니다. **설정 → 로컬 음성 인식**에서 Tiny(32.2MB), Base(59.7MB), Small(190.1MB), Medium(539.2MB), Large v3 Turbo(574.0MB)를 선택해 **다운로드하고 사용**하거나 검증된 모델 파일을 가져옵니다. 기존 Small 기본값과 설치한 모델은 유지합니다. 실행 모듈은 설치파일에 포함되고 음성 모델은 필요한 것만 다운로드합니다.

이미 녹음한 파일은 **새 회의 → 오디오 파일 첨부 → 파일 선택**에서 불러옵니다. 회의 이름과 음성 인식 위치를 지정하고 **회의 만들기**를 누르면 자막 처리가 시작됩니다. 여러 파일은 이름순으로 이어 붙이며 첨부가 끝나면 해당 회의는 녹음 완료 상태가 됩니다.

같은 화면의 **로컬 연산 장치**에서 **자동 선택 / CPU / 발견된 GPU**를 선택합니다. 자동 선택은 Vulkan에서 발견한 GPU를 우선 사용합니다. Intel·NVIDIA 모두 같은 방식으로 지원하지만 GPU 세대와 드라이버에 따라 사용할 수 없는 경우도 있습니다. 저장한 GPU를 찾지 못하거나 GPU 인식이 실패하면 같은 모델로 CPU 처리하고 이유를 표시합니다. 모델을 임의로 낮추거나 음성을 서버로 전송하지 않습니다. **장치 다시 찾기**로 GPU를 다시 확인할 수 있습니다.

**현재 모델 속도 확인**은 앱에 포함된 9.47초 한국어 합성 음성을 선택한 모델·장치로 실제 인식합니다. 마이크와 사용자 녹음, 서버는 사용하지 않습니다. 음성 길이·처리 시간·인식 결과를 보여주며, 처리 시간/음성 길이가 1을 넘으면 이 시험에서는 음성 길이보다 처리가 오래 걸린 것입니다. 모델 로딩을 포함한 1회 측정으로 실제 회의 정확도나 장시간 실시간 처리를 보장하지 않습니다. 장치·모델 변경과 진단은 녹음 및 인식이 끝난 후 실행합니다. GPU 메모리가 충분해 보이더라도 큰 모델의 속도는 이 진단으로 확인하세요.

회의를 만들 때 인식 위치와 자동 정리 여부를 선택하고 녹음을 시작합니다. 서버 또는 모델이 준비되지 않아도 녹음은 PC에 저장됩니다. 서버가 다시 연결되면 남은 작업을 처리합니다. 인식·요약 오류는 원본 녹음을 삭제하지 않습니다.

녹음 중에도 마이크를 변경할 수 있습니다. **일시중지 → 이어하기**는 기존 기록을 보관하며 앱을 다시 실행한 뒤에도 가능합니다. **녹음 종료/녹음 완료**는 기록을 보관하고, **녹음 취소**는 확인 후 현재 회의의 녹음·대화 기록·요약·회의록을 모두 휴지통으로 이동합니다.

**설정 → 자동 요약 → 요약 주기**에서 10~600초 사이의 정수로 주기를 저장할 수 있습니다. 기본값은 30초이며 자동 요약을 켠 모든 회의의 다음 자동 요청부터 적용됩니다. 새 발언이나 수정이 없으면 요청하지 않고, 첫 요약·직접 요청한 요약·최종 회의록은 주기를 기다리지 않습니다. 앱을 다시 실행해도 설정이 유지됩니다.

**설정 → 요약 연결 → vLLM 직접 연결**을 선택하면 별도로 운영하는 vLLM을 사용할 수 있습니다. `http://192.168.0.10:8000` 같은 내부망 주소 또는 HTTPS 주소와 모델 ID를 저장합니다. 주소 끝의 `/v1`은 자동 정규화하며 프록시 기본 경로는 보존합니다. API 키는 서버가 요구할 때만 입력하고, 키 입력란을 비워 저장하면 기존 키를 유지합니다. 삭제는 **저장된 vLLM 키 삭제**를 사용합니다.

주소를 저장한 뒤 모델 목록을 불러오거나 모델 ID를 직접 입력합니다. **요약 연결 확인**은 회의 내용을 보내지 않고 모델 조회·토큰 계산·작은 구조화 JSON 생성을 시험합니다. 서버는 `/v1/models`, `/tokenize`, `/v1/chat/completions`와 JSON Schema 출력을 제공해야 합니다. 입력 6,000 tokens·출력 1,024 tokens 상한을 사용하며, 긴 입력은 로컬 작업에서 나누어 처리합니다.

요약 연결은 음성 인식 서버와 별도입니다. **이 PC에서 인식 + vLLM 직접 연결**은 Meetive 서버 설정 없이 사용할 수 있습니다. 변경한 연결 설정은 다음 요청부터 적용하며 진행 중인 요약은 기존 설정으로 완료합니다. 직접 연결 시 발언 텍스트·용어·관련 요약과 근거가 설정한 vLLM으로 전송됩니다. HTTP는 통신을 암호화하지 않으며, 외부 vLLM의 로그·보관 정책은 해당 서버 운영 설정에 따릅니다. 앱은 외부 서버의 무저장이나 여러 PC의 서버 실행 슬롯 상한을 보장하지 않습니다.

녹음을 종료한 뒤 원문과 근거 음성을 검토하고 **최종 회의록 만들기 → 검토 완료**로 특정 버전을 승인합니다. 누락 음성이나 수집 중단이 있으면 이를 인정한 부분 회의록으로만 승인할 수 있습니다. 승인 이후 수정은 새 초안을 만들며 이전 승인본은 유지합니다.

## 개발 환경

Windows x64, Node.js 24 이상을 사용합니다. 이번 검증 환경은 Node 24.21.0 / npm 11.19.0 / Electron 44.7.0입니다.

```powershell
npm ci
node node_modules/electron/install.js
node tools/native-prepare.mjs
node tools/native-vulkan-prepare.mjs
npm run dev
```

Electron 설치 스크립트가 이미 실행되었다면 두 번째 명령은 생략할 수 있습니다. native 준비는 고정된 공식 배포파일과 Microsoft 런타임 패키지의 크기·SHA-256을 검증합니다. 모델 다운로드는 앱에서 수행하거나 다음 명령을 사용합니다.

Vulkan 준비 명령은 고정한 공식 소스와 도구를 workspace 안에 받아 Windows GPU 모듈을 빌드합니다. 첫 실행은 다운로드·컴파일 시간이 필요합니다. 자세한 내용은 [로컬 실행 모듈 문서](native/README.md)를 참고하세요.

```powershell
node tools/model-download.mjs models
npm run typecheck
npm test
npm run build
npm start
npm run dist
```

`models/`는 개발 시험용입니다. 일반 앱은 `%LOCALAPPDATA%/Meetive/models`를 사용하므로 설정의 모델 가져오기에서 개발 모델을 선택할 수 있습니다.

실제 Electron·AudioWorklet·CPU 인식 통합 시험:

```powershell
node tools/native-fixture.mjs
npm run build
node tools/e2e.mjs
```

가상 마이크에 한국어 합성 WAV를 공급하고 실제 whisper.cpp로 인식합니다. 회의 생성, WAV 저장, 원문 수정, 근거 재생, 재실행 후 보존을 검사합니다. 결과와 화면은 `.test-data/` 아래에 저장합니다. 설치된 한국어 Windows 음성이 필요합니다.

녹음 조작과 모델 선택 시험은 `node tools/model-download.mjs models whisper-tiny-q5_1` 후 `node tools/recording-controls-e2e.mjs`로 실행합니다. 두 가상 마이크의 녹음 중 전환, 일시중지·재실행·이어하기, 취소 확인, 시험 회의만 휴지통 이동, 모델 선택 영속화를 검증합니다. 실제 사용자 보관함과 분리된 `.test-data`를 사용합니다.

vLLM 설정 화면 시험은 빌드 후 `node tools/vllm-settings-e2e.mjs`로 실행합니다. 별도의 프로토콜 모의 서버와 테스트 보관함을 사용하며 실제 vLLM/GPU 추론 시험과 구분합니다.

무음·잡음·작은 목소리·짧은 응답의 실제 Small CPU 시험은 `node tools/stt-quality-smoke.mjs`로 실행합니다. 합성 음성의 정확한 출력과 오류를 보고서에 남기며 실제 회의 품질을 대신하지 않습니다.

장치 선택·설정 유지·5종 모델 표시·실제 CPU 속도 진단 화면은 `node tools/gpu-settings-e2e.mjs`로 시험합니다. GPU가 없는 환경에서는 CPU 전환을 확인하며 실제 Intel/NVIDIA GPU 인식 속도는 별도 PC에서 시험해야 합니다.

서버는 별도 Linux Docker Compose 배포입니다. [배포와 무저장 구성](deploy/README.md), [서버 개발·mock 실행](services/server/README.md)을 참고하세요. mock은 통신 시험용이며 실제 인식·요약으로 표시하지 않습니다.

## 구조

| 경로 | 역할 |
|---|---|
| `src/renderer` | 회의 생성·녹음·편집·검토·설정 React UI |
| `src/audio` | AudioWorklet, 상태 유지 리샘플링, 제한된 PCM 쓰기 큐 |
| `src/main` | Electron 권한·IPC·파일 선택·암호화한 서버 키 |
| `src/core` | 단일 저장 worker, SQLite, WAV 복구, 작업 스케줄, 묶음 |
| `src/inference` | 로컬 CPU·서버 STT와 구조화 요약, 모델 검증 |
| `services/server` | 콘텐츠 비저장 FastAPI·Whisper·로컬/외부 LLM 어댑터 |
| `deploy` | TLS 프록시와 Linux Compose |

- [구현 구조와 동작](docs/architecture.md)
- [로컬 데이터와 복원](docs/local-data.md)
- [검증 기록과 남은 인수 시험](docs/verification.md)
- [로컬 엔진·모델 고정 정보](native/README.md)
- [Meetive 서버를 통한 실시간 자막과 확정 녹취록](docs/stt-routing.md)
- [서버 검증 기록](services/server/docs/verification.md)
- [서버 배포: 로컬 GPU 또는 외부 Whisper·LLM 연결](deploy/README.md)

GPU 없는 서버에는 [compose.cpu.yaml](deploy/compose.cpu.yaml)을 사용합니다. 프로젝트 루트에서 `sh deploy/build-images.sh` 또는 PowerShell의 `.\deploy\build-images.ps1`로 [서버 이미지를 빌드](deploy/README.md#서버-이미지-빌드)합니다. [환경 설정 예제](deploy/.env.cpu.example)의 외부 Whisper·LLM 주소와 모델, 키 파일을 설정하면 Meetive 서버가 해당 API에 연결하며 로컬 추론 모델을 실행하지 않습니다.

현재 구현에는 실제 CPU 인식과 설치파일이 포함됩니다. 물리 마이크의 장시간 수집, RTX 5070 Ti 동시 추론, 실제 한국어 회의 품질, Linux 호스트의 무저장 감사는 별도 하드웨어에서 검증해야 하며 이 개발 릴리스의 합격 결과에 포함하지 않습니다.
