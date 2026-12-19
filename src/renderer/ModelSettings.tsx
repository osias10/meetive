import { useState } from "react";
import type { ClientSettings } from "../shared/contracts";
import { Icon } from "./icons";

export function modelErrorText(message: string): string {
  const messages: Record<string, string> = {
    MODEL_CHECKSUM_MISMATCH:
      "모델 파일의 검증 값이 맞지 않습니다. 선택한 모델의 파일을 가져오거나 다시 다운로드해 주세요.",
    MODEL_SIZE_MISMATCH:
      "모델 파일 크기가 맞지 않습니다. 선택한 모델의 파일을 확인해 주세요.",
    MODEL_VALIDATION_FAILED:
      "모델 파일을 확인하지 못했습니다. 파일 접근 권한을 확인하거나 다시 다운로드해 주세요.",
    MODEL_INSTALL_FAILED:
      "모델을 준비하지 못했습니다. 인터넷 연결, 저장공간과 파일 접근 권한을 확인한 뒤 다시 시도해 주세요.",
    MODEL_INSTALL_IN_PROGRESS:
      "다른 모델을 준비하고 있습니다. 완료된 뒤 다시 선택해 주세요.",
    INVALID_LOCAL_MODEL: "지원하는 목록에서 음성 인식 모델을 선택해 주세요.",
    LOCAL_ENGINE_NOT_INSTALLED:
      "로컬 인식 실행 모듈을 확인할 수 없습니다. Meetive를 다시 설치해 주세요.",
    INVALID_LOCAL_COMPUTE: "목록에서 사용할 CPU 또는 GPU를 선택해 주세요.",
    LOCAL_DEVICE_UNAVAILABLE:
      "선택한 GPU를 찾지 못했습니다. 장치 목록을 새로고침한 뒤 다시 선택해 주세요.",
    GPU_PROBE_BUSY:
      "사용 가능한 GPU를 확인하고 있습니다. 잠시 후 다시 시도해 주세요.",
  };
  if (/^MODEL_DOWNLOAD_HTTP_\d+$/.test(message))
    return "모델 배포 서버에서 파일을 받지 못했습니다. 잠시 후 다시 시도하거나 모델 파일을 가져와 주세요.";
  return messages[message] ?? message;
}

export function ModelSettings({
  settings,
  active,
  busy,
  act,
  refresh,
  notify,
}: {
  settings: ClientSettings;
  active: boolean;
  busy: string | null;
  act: (key: string, action: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const status = settings.model_status;
  const [choice, setChoice] = useState(status.selected_model_id);
  const selected = status.profiles.find((profile) => profile.id === choice);
  const installing = status.profiles.find(
    (profile) => profile.id === status.installing_model,
  );
  const locked =
    active ||
    Boolean(busy) ||
    Boolean(status.installing_model) ||
    settings.local_compute_status.diagnosing ||
    settings.local_compute_status.probing;
  const percent =
    installing?.progress === null || installing?.progress === undefined
      ? null
      : Math.min(100, Math.round(installing.progress * 100));
  const failure =
    selected?.error || (!status.engine_ready ? status.error : null);
  const useInstalledModel = async () => {
    try {
      await window.meetive.selectModel(choice);
    } catch (error) {
      const message = (
        error instanceof Error ? error.message : String(error)
      ).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");
      throw new Error(
        `모델 파일은 준비되었습니다. ${modelErrorText(message)} 준비가 끝나면 ‘이 모델 사용’을 눌러 주세요.`,
      );
    }
  };
  return (
    <div className="local-model-settings">
      <p className="model-hardware">
        <Icon name="monitor" size={16} />이 PC: 메모리{" "}
        {Math.round(settings.hardware.memory_gib)}GB · 논리 CPU{" "}
        {settings.hardware.logical_cores}개
      </p>
      <fieldset className="model-profiles" disabled={locked}>
        <legend>PC 사양에 맞는 모델 선택</legend>
        {status.profiles.map((profile) => (
          <label
            key={profile.id}
            className={`model-profile ${choice === profile.id ? "chosen" : ""}`}
          >
            <span className="model-profile-title">
              <input
                type="radio"
                name="local-model"
                value={profile.id}
                checked={choice === profile.id}
                onChange={() => setChoice(profile.id)}
              />
              <strong>{profile.name}</strong>
            </span>
            <span className="model-profile-badges">
              {settings.hardware.recommended_model_id === profile.id && (
                <span className="badge blue">이 PC 추천</span>
              )}
              {profile.selected && (
                <span className="badge green">현재 선택</span>
              )}
              <span>
                {(profile.bytes / 1_000_000).toFixed(1)}MB ·{" "}
                {profile.installed ? "설치됨" : "미설치"}
              </span>
            </span>
            <span className="model-profile-hardware">
              {profile.hardware_hint}
            </span>
            <span className="model-profile-description">
              {profile.description}
            </span>
          </label>
        ))}
      </fieldset>
      <p className="model-profile-hint">
        모든 모델은 한국어를 지원하며 선택한 CPU 또는 GPU로 실행합니다. 더 큰
        모델은 메모리와 처리 시간이 더 필요할 수 있습니다. 사양별 추천은 선택을
        돕는 기준이며, 선택한 모델의 속도 확인으로 이 PC의 처리 시간을
        비교하세요.
      </p>
      {installing && (
        <div className="model-progress" role="status">
          <div>
            <span>{installing.name} 준비 중</span>
            <strong>{percent ?? 0}%</strong>
          </div>
          <progress max={100} value={percent ?? 0} />
        </div>
      )}
      {failure && (
        <div className="inline-note amber" role="alert">
          <Icon name="alert" size={16} />
          <span>{modelErrorText(failure)}</span>
        </div>
      )}
      <div className="model-actions">
        <button
          className="button secondary small"
          disabled={locked || !selected}
          onClick={() =>
            void act("import-model", async () => {
              try {
                if (await window.meetive.importModel(choice)) {
                  await useInstalledModel();
                  notify("모델 파일을 검증하고 사용할 모델로 선택했습니다.");
                }
              } finally {
                await refresh();
              }
            })
          }
        >
          <Icon name="folder" size={15} />
          선택한 모델 파일 가져오기
        </button>
        <button
          className="button primary small"
          disabled={
            locked || !selected || (selected.selected && selected.ready)
          }
          onClick={() =>
            void act("download-model", async () => {
              try {
                if (!selected?.installed)
                  await window.meetive.downloadModel(choice);
                await useInstalledModel();
                notify("이 PC에서 사용할 음성 인식 모델을 선택했습니다.");
              } finally {
                await refresh();
              }
            })
          }
        >
          <Icon name={selected?.installed ? "check" : "download"} size={15} />
          {installing
            ? "모델 준비 중…"
            : selected?.installed
              ? selected.selected
                ? "현재 사용 중"
                : "이 모델 사용"
              : "다운로드하고 사용"}
        </button>
      </div>
      {selected && (
        <p className="model-profile-hint">
          오프라인 설치 파일: {selected.filename}
        </p>
      )}
      {active && (
        <p className="field-hint">
          녹음을 일시중지하거나 종료한 뒤 모델을 변경할 수 있습니다. 처리 중인
          음성 인식도 완료되어야 합니다.
        </p>
      )}
    </div>
  );
}
