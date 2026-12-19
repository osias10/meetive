# 검증 기록

검증일: 2026-10-10~11. 환경: Windows 11 x64 가상 머신, QEMU CPU 12 논리 코어, Node 24.21.0, Electron 44.7.0, Python 3.14.3. Docker와 실제 Intel/NVIDIA GPU는 제공되지 않았습니다. 기존 기능의 검증 이력과 이번 로컬 GPU·모델 확장 검증을 구분해 기록합니다.

## 기존 기능 검증 (10월 10일)

| 범위 | 방법·결과 |
|---|---|
| 타입·배포 빌드 | TypeScript strict 검사와 Vite/esbuild 프로덕션 빌드 통과 |
| 로컬 상태·프로토콜·DSP | Node 자동 시험 **126개 통과**. 원문 수정 경합, generation, 승인본 불변성, 부분 승인, 토큰 분할, SHA 검증, DSP 지속 상태·anti-alias, 저장 대기·종료 오류, 모델 내부 토큰 제거, 마이크 변경/종료 경합, 일시중지·백업·재실행, 대상 회의 추론 취소·복원, 모델별 설치·선택, 자동 요약 주기와 vLLM 직접 연결, 무음 감지·경계 단어 보존·추론 입력 시간 복원 포함 |
| 자동 요약 주기 | 실제 worker와 HTTP mock에 가짜 시계를 적용하여 30→600→10초 변경, 요청 시작 시각 기준 예약, 진행 중 generation·재시도 상태 보존, 수동·최종 요청 즉시 실행 검증. 실제 Electron 설정 화면에서 기본값·75초 저장·재실행 유지·기존 서버/키/모드/모델 보존·범위/타입 오류 차단·잘못된 저장값 복구 확인 |
| vLLM 직접 요약 | HTTP 프로토콜 모의 서버로 Meetive URL/키 없는 직접 요약, 선택 인증, 모델 조회, 가상 연결 시험, `/v1`·프록시 경로, 실제 tokenizer 응답 예산, JSON·근거·잠금·날짜 검증, 429/503·Retry-After·타임아웃·취소·2MiB 상한·redirect 거부 확인. 실제 worker의 연결 설정 고정, 원문 수정 경합, STT와 요약 재시도 분리, 빈 회의 최종화도 통과. 실제 vLLM/GPU 추론은 미실시 |
| 서버 | Python pytest **37개 통과**. auth/제한/근거 검증/무음/슬롯 상한/연결 종료 후 lease/실제 HTTP·WS gateway 전달 포함 |
| 프로세스 강제 종료·저장 실패 | 실제 별도 Node process를 fsync/DB commit/rename 경계에서 종료한 5개 시험 통과. 60초 WAV 회전, 미확정 꼬리 보존, 과거 generation 차단 |
| 저장 worker + 서버 통합 | 실제 Node worker와 임시 TCP의 명시적 Python mock 연결. STT 원래 문장·결과 JSON 보관, 수동 요약, 원문 정정 후 같은 항목 갱신, revision 승인, 재실행 후 음성 SHA·승인본 유지 통과 |
| 실제 CPU 파일 추론 | whisper.cpp v1.9.2 + small-q5_1, 한국어 합성 음성 9.47초를 6.49초에 처리. 1 segment·66자. 단일 짧은 파일 시험 |
| 사양별 모델 | 공식 고정 revision의 Tiny/Base 모델 실제 다운로드·SHA-256/크기 검증·오프라인 가져오기·다시 열기·CPU 추론 통과. 한국어 합성 음성 9.47초를 Tiny 1.56초, Base 1.92초에 처리. 실시간 처리/회의 품질 합격을 의미하지 않음 |
| 녹음 조작 앱 통합 | 실제 Electron·AudioWorklet과 Chromium 가상 마이크 두 개로 녹음 중 입력 변경·같은 stream PCM 증가, 일시중지 수집 중단·재실행·이어하기 새 stream/WAV 보존, 취소창 돌아가기 후 녹음 지속, 단일 확인으로 대상 시험 회의만 휴지통 이동, Tiny 모델 선택 재시작 유지 확인. 1000×700 창에서 활성/일시중지 버튼이 모두 표시되고 수평 넘침 없음 |
| 실제 앱 통합 | Electron renderer·AudioWorklet·가상 마이크·WAV·실제 CPU 인식·발언 편집·근거 재생·정상 종료·재실행 보존 통과. 개발 앱 실행과 Windows 패키지 실행을 확인. 이번 로컬 인식 개선을 포함한 최종 패키지 + Small 시험: 169,923 samples, 5 segments, 전체 시나리오 45.344초. 표시 자막에 엔진 내부 토큰이 없는 것도 확인 |
| 회의 화면 가독성 | 별도 테스트 데이터의 예시 발언 40개·요약 6개로 실제 Electron 창 1440×900, 1366×768, 1000×700 확인. 메뉴 접기/펼치기, 본문 독립 스크롤, 대화·요약 편집 열기/취소, 요약 필터, 내보내기 메뉴 통과. 작은 창의 빈 회의·모델 미설치 안내 확인. 페이지 오류·수평 넘침 없음. 녹음 제어와 최종 회의록 버튼 모두 화면 안에 유지. 갱신한 Windows 패키지에서도 세 해상도의 동일한 패널 크기·본문 글자 크기 확인 |
| Windows 산출물 | NSIS x64 개발 설치파일 생성, CPU DLL·Silero 음성 감지 모델/helper·라이선스 포함 확인. `release/release-manifest.json`에 설치파일·앱·native 파일 SHA-256과 버전 기록. 코드 서명 없음 |
| 런타임 의존성 감사 | npm audit --omit=dev: 알려진 취약점 0건. 전체 개발 의존성에는 electron-builder의 sprintf-js 간접 경로 moderate 경고가 남음 |

앱 통합 시험의 음원은 Windows 한국어 TTS로 만든 가상 발언이며 실제 회의 녹음이 아닙니다. 스크립트는 반환된 모델 결과를 검사하며 mock을 로컬 인식 결과로 사용하지 않습니다. 개별 음성 추론 기록은 `native/downloads/smoke-report.json`, 앱 통합 결과와 화면은 `.test-data/e2e-*/`에 남습니다.

추가 녹음 조작 시험은 `tools/recording-controls-e2e.mjs`이며 개발 앱과 갱신한 Windows 패키지 모두 통과했습니다. 패키지 결과는 `.test-data/recording-controls-1791633125802/report.json`(20.894초)에 저장했습니다. 사양별 모델의 실제 설치·CPU 추론 보고서는 `.test-data/model-profile-validation/report.json`입니다. 물리 마이크 두 대의 드라이버 전환은 아직 시험하지 않았습니다.

자동 요약 설정 시험은 `tools/summary-settings-e2e.mjs`이며 개발 앱과 갱신한 Windows 패키지 모두 통과했습니다. 패키지 결과는 `.test-data/summary-settings-1791636784797/report.json`(7.479초)에 저장했습니다. 1000×700 창에서 입력·저장 버튼 표시와 수평 넘침 없음도 확인했습니다. 실제 추론 예약은 worker 자동 시험으로 검증했습니다.

vLLM 직접 연결을 포함한 최종 Windows 패키지의 설정 시험은 `.test-data/vllm-settings-1791638683604/report.json`(11.841초)에 저장했습니다. 모델 목록·수동 모델 입력, 키 암호화·삭제·재실행, 잘못된 IPC 입력 10개 원자적 거부, 실제 회의 정보를 사용하지 않는 연결 시험, 설정 미완료 안내, 1000×700 화면의 수평 넘침 없음을 확인했습니다. 같은 패키지의 기존 요약 주기 시험도 `.test-data/summary-settings-1791638678447/report.json`(10.333초)으로 재확인했습니다. 연결 대상은 별도의 HTTP 프로토콜 모의 서버이며 실제 vLLM 모델 추론을 대체한 품질 시험이 아닙니다.

회의 화면은 기본 메뉴를 64px 아이콘 영역으로 접고, 대화와 요약을 같은 너비로 배치합니다. 대화 본문은 11px에서 16px, 요약 상세는 10px에서 15px로 변경했습니다. 아래 높이는 검색·제목·하단 상태를 제외한 실제 스크롤 본문 측정값입니다. 화면 검토용 예시 데이터이며 음성 인식 품질 시험과는 별개입니다. 비교 화면과 측정 기록은 `.test-data/meeting-layout-review/`에 남습니다.

| 창 크기 | 대화 본문 높이 변경 | 요약 본문 높이 변경 |
|---|---|---|
| 1440×900 | 395 → 536px | 398 → 543px |
| 1366×768 | 263 → 404px | 266 → 411px |
| 1000×700 | 200 → 338px | 203 → 345px |

## 로컬 무음 오인식·경계 누락 개선 검증

같은 Small 모델과 같은 합성 WAV로 수정 전후를 비교했습니다. Windows 한국어 TTS(Microsoft Heami Desktop)를 사용했고 사용자 회의나 마이크 녹음은 사용하지 않았습니다. 파일 SHA-256, 실제 인식 원문, sample 범위, 실행 시간과 개별 실패는 `.test-data/stt-quality-20261010/`에 기록했습니다. 이전 구현은 `.test-data/stt-quality-baseline/local.cjs`로 고정하여 `baseline-report.json`에 결과를 남겼습니다.

- 기존 구현은 10초 완전 무음에서 `-감사합니다.`, 낮은 잡음에서 `[감사합니다]`를 출력했습니다. Silero 감지 적용 후 두 경우 모두 자막 없이 완료했습니다.
- 음량을 원래의 5%·10%로 낮춘 문장, 실제로 말한 `감사합니다`·`끝`·`네`, 앞뒤에 5초 무음이 있는 문장에서 발언을 보존했습니다. 원본 WAV와 내부 쉼은 유지합니다.
- 경계 토큰의 midpoint만으로 단어를 버리지 않으며, 한국어 하위 토큰과 불확실한 시각을 포함한 8개 경계 시험을 통과했습니다. 모호한 경계에는 인접 구간의 단어가 중복될 수 있어 검토 표시를 유지합니다.
- 짧은 앞뒤 쉼까지 자르던 실험에서는 `예산은`이 `예사는`으로 바뀌었습니다. 각 끝의 무음이 1초 이상일 때만 자르도록 보완했고 같은 문장의 이름·기한·수량·예산 표현을 다시 확인했습니다.
- 단독 합성 응답 `아니요`는 이전·개선 구현 모두 `안녕`으로 잘못 인식했습니다. 이를 정확한 인식이나 전체 품질 통과로 기록하지 않습니다. VAD가 발화를 지운 것은 아니지만 부정 표현의 모델 오인은 남아 있습니다.

최종 보완 결과는 `final-conservative-report.json`이며 12개 음원 조건 중 11개가 각각의 검사 조건을 통과했고 단독 `아니요`는 실패했습니다. 경계 두 구간의 검사는 빈 결과로 발언을 잃지 않고 검토 표시와 함께 보존하는지 확인한 것입니다. 오른쪽 경계의 `예사는` 등 어휘 오인은 여전히 있어 경계의 정확한 전사를 합격으로 판정하지 않았습니다. 이름·금액을 포함한 전체 문장은 필수 어휘도 확인하며, 한글 수사의 숫자 표기는 CER에 차이를 만들 수 있습니다.

원본 문장·5% 음량·짧은 부정 응답의 별도 beam 1/5 비교는 `decode-report.json`에 있습니다. 이 세 음원에서는 탐색 확대만으로 정확도가 개선되지 않았고 처리 시간이 증가했습니다. 개별 실행 시간은 가상 머신의 단회 측정이며 10초 이내 확정, 장시간 처리 속도 또는 실제 회의 정확도를 보장하지 않습니다.

새 자동 시험은 실제 VAD 실행파일의 무음·잡음, 잘못된 출력·형식, 취소·시간 초과, 음성 감지 실패 시 재시도, 원본 PCM 유지, 연속 구간의 시간 복원, 실제 종료 발언 유지, 짧은 쉼 보존을 포함합니다. 전체 시험 중 기존 vLLM 공통 deadline 시험의 실행 시간 의존성이 발견되어, 제어 가능한 만료 신호로 동일한 단일 deadline 동작을 검증하도록 바꿨습니다. vLLM 제품 구현은 변경하지 않았습니다.

`tools/stt-silence-e2e.mjs`는 실제 Electron·AudioWorklet·Small 설정과 무음 가상 마이크로 시험합니다. 개발 앱에서 167,276 samples를 녹음하고 임시 결과 4회와 최종 발언 모두 빈 상태, 미처리 구간 0, 모든 PCM byte 0, 앱 재실행 후 WAV 해시·녹음량·완료 상태 보존을 확인했습니다. 보고서는 `.test-data/stt-silence-e2e-1791642241012/report.json`입니다.

새 Windows 패키지에서도 같은 무음 시험을 통과했습니다. 170,713 samples, 임시 결과 4회 모두 빈 문자열, 최종 발언 0개, 미처리 작업 0이며 재실행 후 원본 해시가 유지됩니다(전체 시나리오 20.337초). 보고서는 `.test-data/stt-silence-e2e-1791642438316/report.json`입니다. 같은 패키지의 발화·편집·근거 재생·재실행 시험도 `.test-data/e2e-1791642411227/report.json`에 기록했습니다. 이 시험은 모델 디렉터리의 임의 파일 대신 Small을 명시적으로 설치해 사용합니다.

## 로컬 GPU·확장 모델 검증 (10월 11일)

- TypeScript 검사와 전체 Node 자동 시험 **145개 통과**, 실패·건너뜀 0건. 장치 ID/순번 변경, 잘못된 탐지 출력, 설정 복원, GPU 오류 후 같은 음성·모델로 CPU 한 번 재시도, 취소·VAD 오류 분리, 실제 실행 프로세스의 UUID 전달, 진단 중 녹음·모델 변경 차단을 포함합니다. 로그: `.test-data/gpu-unit-tests.log`.
- Vulkan 런타임을 고정한 whisper.cpp v1.9.2 소스로 실제 빌드했습니다. 배포 디렉터리에서 SDK/컴파일러 경로 없이 탐지와 CLI를 실행하고, 의존성이 동봉 `vulkan-1.dll`과 Windows/UCRT뿐인 것을 확인했습니다. GPU가 없는 이 VM의 탐지 결과는 빈 배열입니다.
- 네이티브 실행파일은 없는 GPU, 잘못된 순번, 잘못된 UUID, 유효한 형식이지만 없는 UUID를 거부하며 결과 JSON을 만들지 않았습니다. UUID는 모델 메모리 할당 전에 실제 장치와 재검사합니다. `.test-data/vulkan-native/native-verification.json`에 기록했습니다. 이 결과는 실제 GPU 추론 성공을 의미하지 않습니다.
- Medium과 Large v3 Turbo의 고정된 공식 LFS 메타데이터와 실제 다운로드 파일 크기·SHA-256을 검증했습니다. 선택·가져오기 공통 경로는 모델 자동 시험으로 검증했습니다. 실제 Silero + CPU 최종 인식에서 9.47초 한국어 합성 음성을 각각 26.51초, 27.65초에 처리했습니다. `.test-data/model-catalog-verification/artifacts.json`, `cpu-smoke.json`은 호환성 확인이며 실시간 성능 합격이 아닙니다.
- Small이 `안녕`으로 잘못 인식했던 동일한 1.96초 합성 `아니요` WAV를 새 모델로 확인했습니다. Medium은 `아니요`, Turbo는 `아니요.`로 인식했습니다. 같은 파일 해시와 실제 결과는 `.test-data/stt-quality-20261010/medium-no-report.json`, `turbo-no-report.json`에 있습니다. 한 음원에서의 개선이며 실제 회의·부정 표현 전체 품질을 입증하지 않습니다. 동시 빌드 부하가 있었을 수 있어 이 두 실행의 시간은 성능 비교에 사용하지 않습니다.
- 개발 Electron에서 5개 모델 카드, 자동/CPU 설정 저장·재실행, 잘못된 IPC 입력 11종, 현재 모델 진단, 녹음/진단 중 변경 차단, 1000×700 창 수평 넘침 없음을 확인했습니다. CPU Small 진단은 9.47초 시험 음성을 8.80초에 처리했습니다. 보고서: `.test-data/gpu-settings-1791700679461/report.json`.
- 실제 인식 경로의 GPU 부재→CPU 재실행도 확인했습니다. 탐지 결과만 존재하지 않는 UUID로 주입하고 실제 Vulkan·Silero·CPU 실행파일을 사용했습니다. GPU 요청이 거부된 뒤 CPU로 정확히 한 번 실행해 발언을 얻었고, 작업 ID·generation·151,520 samples·PCM SHA가 유지됐으며 임시파일도 남지 않았습니다. 결과와 화면 상태는 CPU를 표시합니다. 보고서와 재현 스크립트: `.test-data/vulkan-native/integrated-fallback-report.json`, `integrated-fallback-smoke.mjs`.
- 최종 Windows 패키지에서도 같은 설정 E2E를 통과했습니다. 실제 CPU Small 진단은 9.47초 음성을 8.60초(비율 0.91)에 처리했습니다. 모델 5개·입력 오류 11종·설정 저장/재실행·녹음과 진단 잠금·1000×700 화면을 확인했습니다. 보고서와 확인한 화면: `.test-data/gpu-settings-1791701454777/report.json`, `compute-settings.png`.
- 같은 최종 패키지의 실제 Electron·AudioWorklet·가상 마이크·CPU 인식 통합 시험도 통과했습니다. 170,388 samples, 5개 발언을 생성하고 원문 편집·근거 WAV 재생·앱 재실행 후 보존을 확인했습니다. 전체 시나리오 39.251초이며 개별 추론 지연 수치가 아닙니다. 보고서: `.test-data/e2e-1791701512058/report.json`.
- NSIS 설치파일을 갱신하고 `release/release-manifest.json`에 최종 해시를 기록했습니다. 패키지의 Vulkan 파일 17개와 진단 WAV 해시가 원본 manifest와 일치합니다. Vulkan 소스 패치 버전은 `meetive-vulkan-2`이며 설치파일 크기는 130,709,489 bytes입니다.

실제 Intel/NVIDIA 하드웨어는 없으므로 해당 장치의 추론 성공·속도·메모리 사용량은 미실시입니다. GPU 수명·오류 경합 자동 시험은 모의 장치를 사용하고, 위 네이티브 검증과 모델 인식 검증은 실제 실행파일을 사용했습니다.

## 재현

이번 로컬 GPU 확장 검증은 위 별도 기록을 참고하세요. 기존 시나리오를 모두 매번 재실행한 것은 아닙니다.

```powershell
npm run typecheck
npm test
npm run build
node tools/native-prepare.mjs
node tools/native-vulkan-prepare.mjs
node tools/model-download.mjs models
node tools/native-fixture.mjs
node tools/native-smoke.mjs native/downloads/synthetic-korean.wav models
node tools/stt-quality-smoke.mjs
node tools/stt-silence-e2e.mjs
node tools/e2e.mjs
node tools/model-download.mjs models whisper-tiny-q5_1
node tools/recording-controls-e2e.mjs
node tools/summary-settings-e2e.mjs
node tools/vllm-settings-e2e.mjs
node tools/gpu-settings-e2e.mjs
node tools/worker-integration.mjs
npm run dist
node tools/release-manifest.mjs
$env:MEETIVE_E2E_EXECUTABLE = Join-Path (Get-Location) 'release/win-unpacked/Meetive.exe'
node tools/e2e.mjs
```

서버 시험 명령과 개별 케이스는 [서버 검증 기록](../services/server/docs/verification.md)에 있습니다. worker 통합 시험은 해당 Python venv가 필요하며 테스트 전용 번들을 사용해 배포 파일과 독립 실행합니다. 각 실행에서 출력되는 test count가 최종 결과이며 하드웨어 시험과 구분합니다.

## 미실시 인수 항목

| 항목 | 남은 조건 |
|---|---|
| 물리 마이크와 실제 Windows PC | 마이크 제거·장치 변경·잠금·최소화·디스크 부족·실제 Electron 강제 종료 후 수집 범위 확인. 저장 process 단위 강제 종료는 위 자동 시험으로 검증 |
| 로컬 Intel/NVIDIA GPU | 실제 장치별 Vulkan 초기화·한국어 추론·메모리 부족·장치 분리·드라이버 호환성, Medium/Turbo 처리 속도. 현재는 CPU 실행·GPU 프로토콜 모의 시험과 GPU 없는 실제 네이티브 실행만 검증 |
| 장시간 | 실제 시간의 2시간/4시간 수집, 60분 인식 backlog, UI 반응성·메모리·디스크 쓰기 측정 |
| 지연 목표 | 서버 첫 자막/확정 p95 3초/5초, 로컬 5초/10초, 요약 15초를 지정한 부하로 계측 |
| RTX 5070 Ti 16GB | faster-whisper 2개 + Qwen FP8 요약 1개 동시 실행, VRAM·CUDA·모델·vLLM 호환성 |
| 별도 vLLM 직접 연결 | 실제 서버의 주소·모델로 tokenizer·JSON 생성·한국어 회의 품질 검증. 현재는 프로토콜 모의 서버 시험만 수행 |
| 실제 한국어 품질 | CER·이름·숫자·부정·경계, 검수 핵심 항목 20개 이상. 근거 없는 추가/담당자/기한 오인 0, 핵심 누락 2 이하 |
| Linux 무저장 감사 | 실제 image build·TLS·proxy·swap/core 설정 확인, 정상/오류/강제 종료 후 host/container/model volume에 콘텐츠 잔존 검사 |
| 배포 서명 | 정식 코드 서명 인증서와 설치/제거 정책에 따른 배포 승인 |

자동 시험과 짧은 CPU 동작 검증을 제품의 실시간·품질·운영 인수 완료로 해석하지 않습니다. 실제 측정하지 않은 GPU 결과나 모델 파일 hash, 컨테이너 digest를 임의로 기록하지 않았습니다. 배포 환경에서 검증한 조합을 [배포 문서](../deploy/README.md)에 따라 고정해야 합니다.
