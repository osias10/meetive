import type { ClientSettings } from "../shared/contracts";
import { Icon } from "./icons";
import "./compute-settings.css";

export function ComputeSettings({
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
  const status = settings.local_compute_status;
  const locked =
    active ||
    Boolean(busy) ||
    Boolean(settings.model_status.installing_model) ||
    status.diagnosing ||
    status.probing;
  const diagnostic = status.last_diagnostic;
  const currentModelName =
    settings.model_status.profiles.find(
      (profile) => profile.id === settings.model_status.selected_model_id,
    )?.name || settings.model_status.model;
  const missingChoice =
    settings.local_compute.startsWith("vulkan:") &&
    !status.devices.some(
      (device) => `vulkan:${device.id}` === settings.local_compute,
    );
  const staleDiagnostic =
    diagnostic &&
    (diagnostic.model_id !== settings.model_status.selected_model_id ||
      diagnostic.backend !== status.backend ||
      diagnostic.device_name !== status.active_device);
  return (
    <div className="local-compute-settings">
      <div className="compute-heading">
        <h3>로컬 연산 장치</h3>
        <span className={`badge ${status.ready ? "green" : "amber"}`}>
          {status.probing
            ? "장치 확인 중"
            : status.ready
              ? "사용 가능"
              : "확인 필요"}
        </span>
      </div>
      <label className="field-label">
        음성 인식에 사용할 장치
        <select
          aria-label="로컬 연산 장치"
          value={settings.local_compute}
          disabled={locked}
          onChange={(event) => {
            const preference = event.target.value;
            void act("local-compute", async () => {
              await window.meetive.setLocalCompute(preference);
              await refresh();
              notify("로컬 연산 장치를 저장했습니다.");
            });
          }}
        >
          <option value="auto">자동 선택 · 사용 가능한 GPU 우선</option>
          <option value="cpu">CPU</option>
          {status.devices.map((device) => (
            <option key={device.id} value={`vulkan:${device.id}`}>
              {device.name}
              {device.total_memory_bytes > 0
                ? ` · ${(device.total_memory_bytes / 2 ** 30).toFixed(1)}GB`
                : ""}
            </option>
          ))}
          {missingChoice && (
            <option value={settings.local_compute}>
              저장된 GPU · 현재 찾을 수 없음
            </option>
          )}
        </select>
      </label>
      <div
        className="compute-current"
        role="status"
        aria-label="현재 로컬 연산 장치"
      >
        <Icon name="monitor" size={17} />
        <span>
          현재 적용:{" "}
          <strong>
            {status.active_device || (status.backend === "cpu" ? "CPU" : "GPU")}
          </strong>
          {status.backend === "vulkan" && (
            <span className="compute-backend">Vulkan</span>
          )}
        </span>
      </div>
      {status.reason && (
        <p className="compute-reason" role="status">
          {status.reason}
        </p>
      )}
      <div className="compute-actions">
        <button
          type="button"
          className="button secondary small"
          disabled={locked}
          onClick={() =>
            void act("refresh-local-devices", async () => {
              await window.meetive.refreshLocalDevices();
              await refresh();
              notify("로컬 연산 장치 목록을 갱신했습니다.");
            })
          }
        >
          <Icon name="refresh" size={14} />
          {status.probing || busy === "refresh-local-devices"
            ? "확인 중…"
            : "장치 다시 찾기"}
        </button>
        <button
          type="button"
          className="button secondary small"
          disabled={locked || !settings.model_status.ready || !status.ready}
          onClick={() =>
            void act("diagnose-local-model", async () => {
              try {
                await window.meetive.diagnoseLocalModel();
              } finally {
                await refresh();
              }
            })
          }
        >
          <Icon name="clock" size={14} />
          {status.diagnosing || busy === "diagnose-local-model"
            ? "속도 확인 중…"
            : "현재 모델 속도 확인"}
        </button>
      </div>
      <p className="compute-help">
        진단 모델: {currentModelName}. 앱에 포함된 짧은 한국어 합성 음성으로
        현재 모델과 장치의 처리 시간을 확인합니다. 마이크를 켜거나 서버로
        전송하지 않습니다.
      </p>
      {active && (
        <p className="compute-help">
          녹음을 일시중지하거나 종료한 뒤 장치를 변경하고 속도를 확인할 수
          있습니다.
        </p>
      )}
      {diagnostic && (
        <section
          className="compute-diagnostic"
          aria-label="로컬 속도 확인 결과"
        >
          <div className="compute-diagnostic-heading">
            <strong>최근 속도 확인</strong>
            <span>
              {staleDiagnostic ? "이전 설정의 결과" : "현재 설정의 결과"}
            </span>
          </div>
          <p>
            {settings.model_status.profiles.find(
              (profile) => profile.id === diagnostic.model_id,
            )?.name || diagnostic.model_id}{" "}
            · {diagnostic.device_name}
          </p>
          <dl>
            <div>
              <dt>음성 길이</dt>
              <dd>{diagnostic.audio_seconds.toFixed(1)}초</dd>
            </div>
            <div>
              <dt>처리 시간</dt>
              <dd>{diagnostic.elapsed_seconds.toFixed(1)}초</dd>
            </div>
            <div>
              <dt>처리 시간 / 음성 길이</dt>
              <dd>
                {diagnostic.audio_seconds > 0 &&
                Number.isFinite(diagnostic.real_time_factor)
                  ? diagnostic.real_time_factor.toFixed(2)
                  : "—"}
                배
              </dd>
            </div>
          </dl>
          <p
            className={
              diagnostic.passed
                ? "compute-diagnostic-message"
                : "compute-diagnostic-message failed"
            }
          >
            {diagnostic.message}
          </p>
          {diagnostic.transcript && (
            <details>
              <summary>시험 음성 인식 결과</summary>
              <p>{diagnostic.transcript}</p>
            </details>
          )}
          <p className="compute-help">
            비율이 1보다 작으면 음성 길이보다 빨리 처리한 것입니다. 실제 회의의
            인식 정확도나 지속적인 실시간 처리를 보장하지 않습니다.
          </p>
        </section>
      )}
    </div>
  );
}
