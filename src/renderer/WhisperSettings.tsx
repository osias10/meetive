import { useEffect, useState } from "react";
import { Icon } from "./icons";
import type { ClientSettings } from "../shared/contracts";
import { plaintextWhisperUrlRisk } from "../shared/whisper-url";
import "./summary-settings.css";

/** Separate from the Meetive server: a generic OpenAI-compatible `/v1/audio/transcriptions` server. */
export function WhisperSettings({
  settings,
  busy,
  act,
  refresh,
  notify,
}: {
  settings: ClientSettings;
  busy: string | null;
  act: (key: string, action: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [url, setUrl] = useState(settings.whisper_url);
  const [model, setModel] = useState(settings.whisper_model);
  const [key, setKey] = useState("");
  const [dirty, setDirty] = useState(false);
  const [confirmPreview, setConfirmPreview] = useState(false);
  const plaintext = plaintextWhisperUrlRisk(url);
  const savePreview = (enabled: boolean) =>
    void act("whisper-preview", async () => {
      await window.meetive.saveSettings({ whisper_preview: enabled });
      setConfirmPreview(false);
      await refresh();
      notify(
        enabled
          ? "녹음 중 실시간 미리보기 전사를 켰습니다."
          : "녹음 중 실시간 미리보기 전사를 껐습니다.",
      );
    });
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  useEffect(() => {
    if (!dirty) {
      setUrl(settings.whisper_url);
      setModel(settings.whisper_model);
    }
  }, [settings.whisper_url, settings.whisper_model, dirty]);
  const changed = () => {
    setDirty(true);
    setResult(null);
  };
  const request = (action: () => Promise<void>) => async () => {
    setResult(null);
    try {
      await action();
    } catch (error) {
      const message = (
        error instanceof Error ? error.message : String(error)
      ).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");
      setResult({ ok: false, message });
    }
  };
  return (
    <section className="settings-card summary-connection-settings">
      <div className="settings-card-heading">
        <span className="settings-section-icon">
          <Icon name="external" size={20} />
        </span>
        <div>
          <h2>원격 Whisper (OpenAI 호환)</h2>
          <p>
            OpenAI 호환 음성 인식 API(/v1/audio/transcriptions)를 제공하는
            서버로 인식합니다.
          </p>
        </div>
        <span className={`badge ${settings.whisper_url ? "green" : "amber"}`}>
          {settings.whisper_url ? "설정됨" : "설정 필요"}
        </span>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          void act(
            "whisper-save",
            request(async () => {
              await window.meetive.saveSettings({
                whisper_url: url.trim(),
                whisper_model: model.trim(),
                ...(key ? { whisper_api_key: key } : {}),
              });
              setKey("");
              setDirty(false);
              setResult(null);
              await refresh();
              notify("원격 Whisper 설정을 저장했습니다.");
            }),
          );
        }}
      >
        <label className="field-label">
          Whisper 서버 주소
          <input
            type="url"
            aria-label="Whisper 서버 주소"
            value={url}
            placeholder="https://whisper.example.com/v1"
            disabled={Boolean(busy)}
            onChange={(event) => {
              setUrl(event.target.value);
              changed();
            }}
          />
        </label>
        <p className="field-hint">
          HTTPS 주소를 권장합니다. HTTP 주소도 사용할 수 있지만 이 PC
          (localhost) 밖으로는 암호화되지 않습니다. 끝의 /v1은 있어도 없어도
          됩니다.
        </p>
        {plaintext && (
          <div className="inline-note amber" role="alert">
            <Icon name="alert" />
            <span>
              {plaintext === "lan"
                ? "암호화되지 않은 연결입니다. 회의 음성과 API 키가 사내망에 평문으로 전송됩니다."
                : "암호화되지 않은 연결입니다. 회의 음성과 API 키가 네트워크에 평문으로 전송되며, 인터넷 구간에서는 제3자가 볼 수 있습니다."}
            </span>
          </div>
        )}
        <label className="field-label">
          Whisper API 키 <span className="optional">선택</span>
          {settings.has_whisper_api_key && (
            <span className="field-hint registered">
              <Icon name="check" size={11} />
              등록됨
            </span>
          )}
          <input
            type="password"
            aria-label="Whisper API 키"
            autoComplete="new-password"
            value={key}
            disabled={Boolean(busy)}
            placeholder={
              settings.has_whisper_api_key
                ? "비워 두면 저장된 키를 유지합니다."
                : "인증이 없는 서버는 비워 두세요."
            }
            onChange={(event) => {
              setKey(event.target.value);
              changed();
            }}
          />
        </label>
        {settings.has_whisper_api_key && (
          <button
            type="button"
            className="button subtle small danger-text"
            disabled={Boolean(busy) || dirty}
            title={
              dirty
                ? "연결 설정을 먼저 저장해 주세요."
                : "저장된 Whisper 인증 키 삭제"
            }
            onClick={() =>
              void act("whisper-key-clear", async () => {
                await window.meetive.saveSettings({ whisper_api_key: "" });
                setKey("");
                setResult(null);
                await refresh();
                notify("저장된 Whisper API 키를 삭제했습니다.");
              })
            }
          >
            저장된 Whisper 키 삭제
          </button>
        )}
        <label className="field-label">
          모델 이름
          <input
            aria-label="Whisper 모델 이름"
            value={model}
            maxLength={256}
            placeholder="whisper-1"
            disabled={Boolean(busy)}
            onChange={(event) => {
              setModel(event.target.value);
              changed();
            }}
          />
        </label>
        <p className="field-hint">
          서버에 등록된 모델 이름을 입력하세요. 예: whisper-1, large-v3-turbo.
          비워 두면 whisper-1을 사용합니다.
        </p>
        <div className="summary-connection-actions">
          <button
            type="button"
            className="button secondary small"
            disabled={Boolean(busy) || dirty || !settings.whisper_url}
            title={
              dirty
                ? "연결 설정을 먼저 저장해 주세요."
                : "실제 회의 음성 대신 1초 무음으로 저장한 연결 시험"
            }
            onClick={() =>
              void act(
                "whisper-test",
                request(async () => {
                  setResult(await window.meetive.testWhisperConnection());
                }),
              )
            }
          >
            {busy === "whisper-test" ? "확인 중…" : "연결 확인"}
          </button>
          <button
            className="button primary small"
            disabled={Boolean(busy) || !dirty}
          >
            {busy === "whisper-save" ? "저장 중…" : "설정 저장"}
          </button>
        </div>
        {result && (
          <p
            role="status"
            className={`summary-connection-result ${result.ok ? "success" : "failed"}`}
          >
            <Icon name={result.ok ? "check" : "alert"} size={14} />
            <span>{result.message}</span>
          </p>
        )}
      </form>
      <label className="switch-row">
        <span>
          <strong>녹음 중 실시간 미리보기 전사</strong>
          <small>
            {settings.whisper_preview
              ? "녹음 중 약 2초마다 진행 중인 구간을 다시 전송합니다."
              : "꺼져 있으면 발언 구간이 끝난 뒤에만 전송합니다."}
          </small>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label="녹음 중 실시간 미리보기 전사"
          checked={settings.whisper_preview || confirmPreview}
          disabled={Boolean(busy)}
          onChange={(event) => {
            if (event.target.checked) setConfirmPreview(true);
            else if (confirmPreview) setConfirmPreview(false);
            else savePreview(false);
          }}
        />
        <span className="switch" aria-hidden="true" />
      </label>
      {confirmPreview && !settings.whisper_preview && (
        <div className="inline-note amber" role="alertdialog">
          <Icon name="alert" />
          <span>
            미리보기를 켜면 녹음 중 약 2초마다 아직 끝나지 않은 구간의 음성을
            다시 전송합니다. OpenAI 같은 유료 API는 사용 요금이 여러 배로 늘고,
            자체 서버는 부하가 커집니다. 최종 전사는 미리보기와 관계없이
            진행됩니다.
          </span>
          <span className="flex-spacer" />
          <button
            type="button"
            className="button secondary small"
            onClick={() => setConfirmPreview(false)}
          >
            취소
          </button>
          <button
            type="button"
            className="button primary small"
            disabled={Boolean(busy)}
            onClick={() => savePreview(true)}
          >
            켜기
          </button>
        </div>
      )}
      <div className="privacy-note">
        <Icon name="shield" size={15} />
        <p>
          이 방식을 선택한 회의의 음성을{" "}
          {url.trim() || settings.whisper_url || "설정한 원격 Whisper 서버"}로
          전송합니다. 외부 서버의 로그·보관 정책이 적용됩니다. 녹음과 자막은 이
          PC에 저장됩니다.
        </p>
      </div>
    </section>
  );
}
