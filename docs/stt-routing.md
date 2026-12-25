# Meetive 서버의 실시간 자막과 확정 녹취록

## 목표

녹음 중에는 가능한 한 빨리 자막을 보여 주고, 회의록에는 구간마다 한 번만 확정한 문장을 사용한다. 서버 접속을 기다리느라 PC 녹음이 멈추면 안 된다. 두 API를 같은 모델에 연결할 필요는 없다.

| 구성 | 회의 중 미리보기 | 확정 및 파일 가져오기 |
|---|---|---|
| Audio + Realtime | Realtime의 중간 자막 | Audio 우선. 실패하면 같은 구간의 Realtime 완료 결과 사용 |
| Audio만 | 기존 2초 간격 미리보기 | Audio |
| Realtime만 | Realtime의 중간 자막 | Realtime 완료 결과 사용. 결과가 없으면 저장된 구간을 다시 전송 |
| 두 경로 모두 응답 없음 | 녹음 유지, 자막 대기 | PC에 남은 작업을 재시도 |

## 데이터 흐름

```mermaid
flowchart TD
    Capture[마이크 PCM] --> Store[PC에 WAV와 구간 저장]
    Store --> Live[Realtime 연결]
    Live -->|중간 결과| UI[화면 자막]
    Live -->|완료 결과| Choice{구간별 결과 선택}
    Store --> Jobs[확정 작업 큐]
    Jobs --> Audio[Audio API]
    Audio --> Choice
    Jobs -->|Realtime 단독 또는 복구| Live
    Choice -->|검증 성공| DB[확정 녹취록]
    DB --> Summary[회의록 요약]
    Choice -->|두 경로 실패| Jobs
```

1. 데스크톱의 서버 인식 모드는 녹음 시작 시 인증된 `GET /v1/capabilities`에서 실시간 전사 지원 여부를 읽는다. 기존 서버가 해당 정보를 주지 않으면 기존 방식으로 동작한다. 모델 목록만으로 실제 연결 성공을 가정하지 않는다.
2. PC가 원본 저장을 마친 뒤 16 kHz 모노 PCM16을 실시간 경로에 전달한다. 기존 `UnitPlanner`의 800 ms 무음 또는 최대 20초 경계에서 정확히 자른다. 한 프레임 안에 경계가 있어도 뒷부분은 다음 구간에 속한다.
3. 새 WebSocket `/v1/stt/live`는 구간당 한 연결을 사용한다. 중간 결과는 현재 구간의 화면만 갱신한다. 완료 결과는 같은 스트림과 시작·끝 샘플에 해당하는 확정 작업에서만 사용한다. 연결이 밀리거나 끊기면 미리보기를 포기하고 저장된 PCM으로 복구한다.
4. 기존 `/v1/stt`와 PC 작업 큐는 파일 가져오기, 앱 재시작, 재시도에도 사용한다. Audio에 타임스탬프가 있으면 앞뒤 문맥을 포함해 인식하고 해당 구간만 반영한다. 시간 정보가 없는 Realtime 및 간소화한 JSON 요청은 해당 구간만 전송해 인접 발언의 중복을 줄인다. 이 결과는 구간 단위로 표시한다. 인접 음성이 섞이지 않으므로 서버는 "경계 확인 필요"를 붙이지 않고, 20초에서 강제로 잘린 구간은 PC가 붙인다.
5. 저장은 기존 `claimUnit → acceptStt` 경로에서만 한다. 작업 ID, 실행 세대, 구간 범위를 검증한다. 이미 확정하거나 사용자가 편집한 문장, 요약에 인용된 문장을 뒤늦은 결과로 교체하지 않는다. 중간 자막은 요약에 보내지 않는다.

## 외부 API와 연결

- Audio는 `/v1/audio/transcriptions`를 사용한다. Wyoming을 경유할 때는 `file`, `model`, `language`, `response_format=json`만 보낸다. 일반 서버에서는 거절된 옵션만 빼고 다시 요청한다. 용어집 길이 초과는 해당 요청에만 적용한다. 두 경로를 함께 쓰면 확정 작업의 Audio 응답을 `WHISPER_FALLBACK_TIMEOUT`초까지 기다린다.
- [RLLM 및 vLLM Realtime](https://docs.vllm.ai/en/stable/examples/speech_to_text/realtime/)은 `/v1/realtime?model=…`과 16 kHz PCM을 사용한다. 초기 commit과 마지막 final commit을 구분한다. `transcription.delta`와 `transcription.done`을 각각 미리보기와 완료로 처리한다.
- [OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime-transcription/)은 `/v1/realtime?intent=transcription`과 24 kHz PCM을 사용한다. 오디오는 전송 직전에 변환하며 원본 시각은 16 kHz 기준으로 유지한다. 구간 끝에서 commit한 뒤 해당 항목의 completed 이벤트를 확인한다. 구간 끝의 commit 전에는 결과를 보내지 않는 모델도 있다. PC는 녹음 중 중간 결과를 한 번도 받지 못했고 현재 연결이 3초를 넘으면, Audio가 있을 때 2초 미리보기를 다시 사용한다.
- 실시간 연결은 확정 작업 슬롯과 별도인 `REALTIME_MAX_SESSIONS`개까지 허용한다. 구간 종료 후 PC가 연결을 끊으면 외부 세션도 즉시 닫는다. Realtime만 있는 서버는 미리보기 요청을 거절한다.
- Realtime 주소와 모델은 관리자가 명시한다. 별도 주소로 기존 Whisper 키를 자동 전달하지 않는다. 외부 서비스의 키는 서버에서만 읽는다. 회의 음성, 발언, 인증 정보는 서버 로그와 파일에 남기지 않는다.
- 두 API를 모두 켜면 같은 구간이 두 곳에 전송되며 각 서비스의 비용과 보관 정책이 적용된다. 기존 데스크톱 직접 연결과 로컬 모드는 독립적으로 유지한다.

## 장애 및 검증 기준

- Realtime 장애 시 현재 구간의 임시 자막을 취소하고 Audio 경로를 유지한다. 재연결은 이후 구간에서 시도한다. 부분 결과만 받은 연결은 확정에 쓰지 않는다.
- Audio 실패 시 같은 범위의 검증된 Realtime 완료 결과를 우선 사용한다. 저장된 결과가 없으면 설정된 Realtime 경로로 재생한다. 양쪽 모두 실패하면 구간 상태를 완료로 바꾸지 않는다.
- 일시정지·종료 때 마지막 구간까지 닫는다. 녹음을 재개할 때 새 스트림 ID를 사용한다. 연결 설정 변경·회의 삭제·앱 종료 후에는 이전 세션의 늦은 응답을 폐기한다.
- 합성 PCM과 모의 HTTP 및 WebSocket 서버로 양쪽 성공, 각 단독 구성, 연결 중단, 잘못된 응답, 인증 실패, 늦은 완료, 복구 및 구버전 호환을 확인한다. 실제 모델의 자막 지연과 한국어 인식 품질은 별도로 측정한다.
