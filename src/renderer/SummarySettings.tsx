import { useEffect, useState } from "react";
import {
  DEFAULT_SUMMARY_INTERVAL_SECONDS,
  MIN_SUMMARY_INTERVAL_SECONDS,
  MAX_SUMMARY_INTERVAL_SECONDS,
  isSummaryIntervalSeconds,
} from "../shared/summary-settings";
import { Icon } from "./icons";
import type { ClientSettings } from "../shared/contracts";
import "./summary-settings.css";

export function SummarySettings({
  seconds,
  busy,
  act,
  refresh,
  notify,
}: {
  seconds: number;
  busy: string | null;
  act: (key: string, action: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [input, setInput] = useState(String(seconds));
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setInput(String(seconds));
  }, [seconds, dirty]);
  const value = Number(input);
  const valid = isSummaryIntervalSeconds(value);
  return (
    <section className="settings-card summary-settings">
      <div className="settings-card-heading">
        <span className="settings-section-icon">
          <Icon name="sparkles" size={20} />
        </span>
        <div>
          <h2>자동 요약</h2>
          <p>새로 확정되거나 수정된 발언을 모아 정리하는 주기입니다.</p>
        </div>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || busy) return;
          void act("summary-interval", async () => {
            await window.meetive.saveSettings({
              summary_interval_seconds: value,
            });
            await refresh();
            setDirty(false);
            notify(`자동 요약 주기를 ${value}초로 저장했습니다.`);
          });
        }}
      >
        <div className="summary-interval-controls">
          <label className="field-label">
            요약 주기
            <span className="summary-interval-input">
              <input
                type="number"
                min={MIN_SUMMARY_INTERVAL_SECONDS}
                max={MAX_SUMMARY_INTERVAL_SECONDS}
                step={1}
                required
                aria-label="자동 요약 주기(초)"
                aria-describedby="summary-interval-hint"
                aria-invalid={dirty && !valid}
                value={input}
                disabled={busy === "summary-interval"}
                onChange={(event) => {
                  setInput(event.target.value);
                  setDirty(true);
                }}
              />
              <span>초</span>
            </span>
          </label>
          <button
            className="button primary small"
            disabled={Boolean(busy) || !valid || value === seconds}
          >
            {busy === "summary-interval" ? "저장 중…" : "요약 주기 저장"}
          </button>
          <span className="summary-interval-current">
            현재 적용: {seconds}초
          </span>
        </div>
        <p
          id="summary-interval-hint"
          className={`summary-interval-hint${dirty && !valid ? " invalid" : ""}`}
        >
          {MIN_SUMMARY_INTERVAL_SECONDS}~{MAX_SUMMARY_INTERVAL_SECONDS}초 사이의
          정수로 입력하세요. 기본값은 {DEFAULT_SUMMARY_INTERVAL_SECONDS}
          초입니다.
        </p>
      </form>
      <p className="summary-interval-description">
        자동 요약을 켠 모든 회의에 적용됩니다. 녹음 중에도 변경할 수 있으며 다음
        자동 요약부터 반영됩니다. 새 발언이나 수정이 없으면 요청하지 않습니다.
        직접 요청한 요약과 최종 회의록은 이 주기를 기다리지 않습니다.
      </p>
    </section>
  );
}

export function SummaryConnectionSettings({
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
  const [provider, setProvider] = useState(settings.summary_provider);
  const [url, setUrl] = useState(settings.vllm_url);
  const [model, setModel] = useState(settings.vllm_model);
  const [key, setKey] = useState("");
  const [dirty, setDirty] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  useEffect(() => {
    if (!dirty) {
      setProvider(settings.summary_provider);
      setUrl(settings.vllm_url);
      setModel(settings.vllm_model);
    }
  }, [
    settings.summary_provider,
    settings.vllm_url,
    settings.vllm_model,
    dirty,
  ]);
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
  const direct = provider === "vllm";
  const savedDirect = settings.summary_provider === "vllm";
  const canTest = savedDirect
    ? Boolean(settings.vllm_url && settings.vllm_model)
    : Boolean(settings.server_url && settings.has_api_key);
  return (
    <section className="settings-card summary-connection-settings">
      <div className="settings-card-heading">
        <span className="settings-section-icon">
          <Icon name="server" size={20} />
        </span>
        <div>
          <h2>요약 연결</h2>
          <p>음성 인식과 별도로, 회의 내용을 정리할 서버를 선택합니다.</p>
        </div>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          void act("summary-connection-save", async () => {
            await window.meetive.saveSettings({
              summary_provider: provider,
              ...(provider === "vllm"
                ? {
                    vllm_url: url.trim(),
                    vllm_model: model.trim(),
                    ...(key ? { vllm_api_key: key } : {}),
                  }
                : {}),
            });
            setKey("");
            setDirty(false);
            setResult(null);
            setModels([]);
            await refresh();
            notify("요약 연결 설정을 저장했습니다.");
          });
        }}
      >
        <label className="field-label">
          요약 연결 방식
          <select
            aria-label="요약 연결 방식"
            value={provider}
            disabled={Boolean(busy)}
            onChange={(event) => {
              setProvider(
                event.target.value as ClientSettings["summary_provider"],
              );
              changed();
            }}
          >
            <option value="meetive">Meetive 서버</option>
            <option value="vllm">vLLM 직접 연결</option>
          </select>
        </label>
        {direct ? (
          <>
            <label className="field-label">
              vLLM 서버 주소
              <input
                type="url"
                aria-label="vLLM 서버 주소"
                value={url}
                required
                placeholder="http://192.168.0.10:8000/v1"
                disabled={Boolean(busy)}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setModels([]);
                  changed();
                }}
              />
            </label>
            <p className="field-hint">
              HTTP·HTTPS 주소를 입력하세요. 끝의 /v1은 있어도 없어도 됩니다.
            </p>
            <label className="field-label">
              vLLM API 키 <span className="optional">선택</span>
              {settings.has_vllm_api_key && (
                <span className="field-hint registered">
                  <Icon name="check" size={11} />
                  등록됨
                </span>
              )}
              <input
                type="password"
                aria-label="vLLM API 키"
                autoComplete="new-password"
                value={key}
                disabled={Boolean(busy)}
                placeholder={
                  settings.has_vllm_api_key
                    ? "비워 두면 저장된 키를 유지합니다."
                    : "인증이 없는 서버는 비워 두세요."
                }
                onChange={(event) => {
                  setKey(event.target.value);
                  changed();
                }}
              />
            </label>
            {settings.has_vllm_api_key && (
              <button
                type="button"
                className="button subtle small danger-text"
                disabled={Boolean(busy) || dirty}
                title={
                  dirty
                    ? "연결 설정을 먼저 저장해 주세요."
                    : "저장된 vLLM 인증 키 삭제"
                }
                onClick={() =>
                  void act("summary-key-clear", async () => {
                    await window.meetive.saveSettings({ vllm_api_key: "" });
                    setKey("");
                    setResult(null);
                    await refresh();
                    notify("저장된 vLLM API 키를 삭제했습니다.");
                  })
                }
              >
                저장된 vLLM 키 삭제
              </button>
            )}
            <label className="field-label">
              vLLM 모델 ID
              <input
                aria-label="vLLM 모델 ID"
                list="summary-vllm-models"
                value={model}
                placeholder="목록에서 선택하거나 모델 ID를 입력하세요."
                disabled={Boolean(busy)}
                onChange={(event) => {
                  setModel(event.target.value);
                  changed();
                }}
              />
              <datalist id="summary-vllm-models">
                {models.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
            </label>
            <div className="summary-model-actions">
              <button
                type="button"
                className="button secondary small"
                disabled={
                  Boolean(busy) || dirty || !savedDirect || !settings.vllm_url
                }
                title={
                  dirty
                    ? "주소와 키를 먼저 저장해 주세요."
                    : "저장한 vLLM 서버의 모델 목록 조회"
                }
                onClick={() =>
                  void act(
                    "summary-model-list",
                    request(async () => {
                      const available =
                        await window.meetive.listSummaryModels();
                      setModels(available);
                      setResult({
                        ok: true,
                        message: available.length
                          ? `모델 ${available.length}개를 불러왔습니다. 모델 ID 입력란에서 선택하세요.`
                          : "서버에 사용 가능한 모델이 없습니다. 모델 ID를 직접 입력할 수도 있습니다.",
                      });
                    }),
                  )
                }
              >
                {busy === "summary-model-list"
                  ? "불러오는 중…"
                  : "모델 목록 불러오기"}
              </button>
              <span className="field-hint">
                주소와 키를 저장한 뒤 목록을 불러올 수 있습니다.
              </span>
            </div>
          </>
        ) : (
          <p className="summary-connection-description">
            아래 Meetive 서버의 주소와 API 키를 사용합니다. 직접 연결을 선택하면
            Meetive 서버 없이도 로컬 음성 인식과 요약을 함께 사용할 수 있습니다.
          </p>
        )}
        <div className="summary-connection-actions">
          <button
            type="button"
            className="button secondary small"
            disabled={Boolean(busy) || dirty || !canTest}
            title={
              dirty
                ? "연결 설정을 먼저 저장해 주세요."
                : "실제 회의 내용을 전송하지 않고 저장한 연결 시험"
            }
            onClick={() =>
              void act(
                "summary-connection-test",
                request(async () => {
                  setResult(
                    await (savedDirect
                      ? window.meetive.testSummaryConnection()
                      : window.meetive.testConnection()),
                  );
                }),
              )
            }
          >
            {busy === "summary-connection-test" ? "확인 중…" : "요약 연결 확인"}
          </button>
          <button
            className="button primary small"
            disabled={Boolean(busy) || !dirty}
          >
            {busy === "summary-connection-save" ? "저장 중…" : "요약 연결 저장"}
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
      <div className="privacy-note">
        <Icon name="shield" size={15} />
        <p>
          {direct
            ? `요약에 필요한 발언 텍스트와 근거를 ${url.trim() || "설정한 vLLM 서버"}로 전송합니다. 외부 서버의 로그·보관 정책이 적용됩니다. 녹음과 요약 결과는 이 PC에 저장됩니다.`
            : "Meetive 서버는 요약 요청 내용을 처리 중에만 사용합니다. 요약 결과는 이 PC에 저장됩니다."}
        </p>
      </div>
      <p className="summary-connection-description">
        저장 후 다음 요약부터 적용됩니다. 진행 중인 요청은 시작 당시 연결로
        완료합니다. 연결 확인에는 실제 회의 내용을 사용하지 않습니다.
      </p>
    </section>
  );
}
