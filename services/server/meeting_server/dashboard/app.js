"use strict";

(() => {
  const byId = (id) => document.getElementById(id);
  const number = new Intl.NumberFormat("ko-KR");
  const definitions = {
    stt: { name: "음성 인식", caption: "Whisper · Speech to text", icon: "≋" },
    summary: { name: "회의 요약", caption: "LLM · Meeting summary", icon: "✧" },
  };
  const modes = {
    external: "외부 API",
    local: "로컬 모델",
    mock: "모의 엔진",
    disabled: "미사용",
    unknown: "확인 불가",
  };
  let connected = false;
  let session = 0;
  let timer;
  let pending;
  let snapshot;

  function duration(ms) {
    if (ms == null) return "—";
    if (ms < 1000) return `${number.format(Math.round(ms))} ms`;
    return `${number.format(Math.round(ms / 100) / 10)}초`;
  }

  function uptime(seconds) {
    if (seconds == null) return "—";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 1) return "1분 미만";
    if (minutes < 60) return `${minutes}분`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}시간 ${minutes % 60}분`;
    return `${Math.floor(hours / 24)}일 ${hours % 24}시간`;
  }

  function date(value) {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime())
      ? "—"
      : parsed.toLocaleString("ko-KR", { hour12: false });
  }

  function state(service) {
    if (!service.enabled)
      return [
        "",
        "사용하지 않음",
        "이 서버 역할에서는 실행하지 않는 서비스입니다.",
      ];
    if (!service.reachable)
      return [
        "red",
        "서버 연결 불가",
        "서비스의 상태를 가져올 수 없습니다. 서버와 내부 연결을 확인해 주세요.",
      ];
    if (!service.ready)
      return [
        "amber",
        "준비되지 않음",
        "서비스가 요청을 처리할 준비를 마치지 못했습니다.",
      ];
    if (service.metrics?.last_outcome === "error")
      return [
        "red",
        "최근 요청 실패",
        "마지막 추론 요청이 실패했습니다. 아래 오류 코드와 연결 설정을 확인해 주세요.",
      ];
    if (service.metrics?.last_outcome === "success")
      return [
        "green",
        "최근 요청 성공",
        "마지막 추론 요청이 정상 완료되었습니다. 현재 연결 상태를 보장하는 실시간 검사는 아닙니다.",
      ];
    if (service.readiness_scope === "configuration")
      return [
        "amber",
        "연결 설정 완료",
        "외부 API가 설정되었습니다. 실제 연결은 첫 추론 요청 결과로 확인할 수 있습니다.",
      ];
    return [
      "green",
      service.mode === "mock" ? "모의 엔진 준비" : "모델 준비 완료",
      "요청을 처리할 준비가 되었습니다. 아직 완료된 추론 요청이 없습니다.",
    ];
  }

  function renderService(kind, service) {
    const definition = definitions[kind];
    const card =
      byId("service-template").content.firstElementChild.cloneNode(true);
    card.classList.add(kind);
    const field = (name) => card.querySelector(`[data-field="${name}"]`);
    const set = (name, value) => {
      field(name).textContent = value;
    };
    set("name", definition.name);
    set("caption", definition.caption);
    card.querySelector(".service-icon").textContent = definition.icon;
    set("mode", modes[service.mode] || modes.unknown);
    field("mode").classList.add(
      service.mode === "external" ? "external" : "neutral",
    );
    const [color, label, description] = state(service);
    if (color) field("light").classList.add(color);
    set("state", label);
    set("description", description);
    set("model", service.model || "—");
    set(
      "endpoint",
      service.endpoint ||
        (service.mode === "local"
          ? "서버 내부 모델"
          : service.mode === "mock"
            ? "모의 응답"
            : "—"),
    );
    set(
      "revision",
      !service.revision || service.revision === "unknown"
        ? "미지정"
        : service.revision,
    );
    const metrics =
      service.enabled && service.reachable ? service.metrics : null;
    set("capacity", metrics ? `${metrics.active} / ${metrics.capacity}` : "—");
    field("progress").max = metrics?.capacity || 1;
    field("progress").value = metrics?.active || 0;
    field("progress").hidden = !metrics;
    set("average", duration(metrics?.average_duration_ms));
    set("busy", metrics ? number.format(metrics.busy) : "—");
    set("duplicates", metrics ? number.format(metrics.duplicates) : "—");
    set(
      "running",
      service.reachable && service.enabled
        ? `가동 ${uptime(service.uptime_seconds)}`
        : "상태 정보 없음",
    );
    set(
      "count",
      metrics
        ? `완료 ${number.format(metrics.completed)} · 실패 ${number.format(metrics.failed)}`
        : "집계할 수 없음",
    );
    return card;
  }

  function renderRecent(kind, service) {
    const row = document.createElement("tr");
    const metrics =
      service.enabled && service.reachable ? service.metrics : null;
    const outcome = metrics?.last_outcome;
    const result = !service.enabled
      ? "미사용"
      : !metrics
        ? "조회 불가"
        : outcome === "success"
          ? "성공"
          : outcome === "error"
            ? "실패"
            : "아직 없음";
    for (const [index, value] of [
      definitions[kind].name,
      result,
      duration(metrics?.last_duration_ms),
      date(metrics?.last_finished_at),
      metrics?.last_error_code || "—",
    ].entries()) {
      const cell = document.createElement("td");
      if (index === 1) {
        const badge = document.createElement("span");
        badge.className = `result ${outcome === "success" ? "success" : outcome === "error" ? "error" : "empty"}`;
        badge.textContent = value;
        cell.append(badge);
      } else {
        cell.textContent = value;
      }
      row.append(cell);
    }
    return row;
  }

  function render(data) {
    const enabled = Object.values(data.services).filter(
      (service) => service.enabled,
    );
    const complete = enabled.every(
      (service) => service.reachable && service.metrics,
    );
    const total = (key) =>
      complete
        ? number.format(
            enabled.reduce((sum, service) => sum + service.metrics[key], 0),
          )
        : "—";
    byId("total-active").textContent = total("active");
    byId("total-capacity").textContent = complete
      ? ` / ${total("capacity")}`
      : "조회 불가";
    byId("total-completed").textContent = total("completed");
    byId("total-failed").textContent = total("failed");
    byId("uptime").textContent = uptime(data.uptime_seconds);
    byId("started-at").textContent = `${date(data.started_at)} 시작`;
    byId("role").textContent =
      data.role === "all"
        ? "통합 서버"
        : data.role === "gateway"
          ? "Gateway"
          : data.role === "stt"
            ? "STT 서버"
            : "Summary 서버";
    byId("mock").hidden =
      !data.mock && !enabled.some((service) => service.mode === "mock");
    const attention = data.overall !== "ready";
    byId("health-banner").classList.toggle("attention", attention);
    byId("overall-light").className =
      `status-light ${attention ? "amber" : "green"}`;
    byId("overall-title").textContent = attention
      ? "확인이 필요한 서비스가 있습니다"
      : "서버가 요청을 받을 준비가 되었습니다";
    byId("overall-detail").textContent = attention
      ? "서비스별 준비 상태와 최근 처리 결과를 확인해 주세요."
      : "외부 API의 실제 응답 여부는 각 서비스의 최근 요청 결과를 확인해 주세요.";
    byId("services").replaceChildren(
      ...Object.keys(definitions).map((kind) =>
        renderService(kind, data.services[kind]),
      ),
    );
    byId("recent").replaceChildren(
      ...Object.keys(definitions).map((kind) =>
        renderRecent(kind, data.services[kind]),
      ),
    );
    byId("updated-at").textContent = `마지막 갱신 ${date(data.checked_at)}`;
    byId("auth").hidden = true;
    byId("dashboard").hidden = false;
    byId("toolbar").hidden = false;
  }

  function showError(message) {
    byId("error").textContent = message;
    byId("error").hidden = false;
  }

  function clearDashboard() {
    session++;
    clearTimeout(timer);
    pending?.abort();
    pending = undefined;
    connected = false;
    snapshot = undefined;
    byId("password").value = "";
    byId("auth").hidden = false;
    byId("dashboard").hidden = true;
    byId("toolbar").hidden = true;
    byId("error").hidden = true;
    byId("services").replaceChildren();
    byId("recent").replaceChildren();
    byId("connect").disabled = false;
    byId("refresh").disabled = false;
    byId("username").focus();
  }

  async function logout() {
    byId("logout").disabled = true;
    try {
      const response = await fetch("/dashboard/logout", {
        method: "POST",
        headers: { "X-Meetive-Dashboard": "1" },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("logout");
      clearDashboard();
    } catch {
      showError(
        "로그아웃하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요.",
      );
    } finally {
      byId("logout").disabled = false;
    }
  }

  async function refresh() {
    if (pending) return;
    clearTimeout(timer);
    const currentSession = session;
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(), 6500);
    byId("refresh").disabled = true;
    byId("connect").disabled = true;
    try {
      const response = await fetch("/v1/status", {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (currentSession !== session) return;
      if (response.status === 401 || response.status === 403) {
        const wasConnected = connected;
        clearDashboard();
        if (wasConnected)
          showError("로그인 세션이 만료되었습니다. 다시 로그인해 주세요.");
        return;
      }
      if (!response.ok) throw new Error("status");
      const data = await response.json();
      if (currentSession !== session) return;
      if (data.version !== 1 || !data.services?.stt || !data.services?.summary)
        throw new Error("format");
      render(data);
      connected = true;
      snapshot = data;
      byId("error").hidden = true;
    } catch {
      if (currentSession !== session) return;
      showError(
        snapshot
          ? "상태를 새로 가져오지 못했습니다. 아래는 마지막으로 확인한 정보이며, 연결을 다시 시도합니다."
          : "서버 상태를 가져오지 못했습니다. 서버 주소와 연결을 확인한 뒤 다시 시도해 주세요.",
      );
      if (snapshot) {
        byId("health-banner").classList.add("attention");
        byId("overall-light").className = "status-light amber";
        byId("overall-title").textContent = "상태 갱신이 지연되고 있습니다";
        byId("overall-detail").textContent =
          "표시된 수치는 현재 상태와 다를 수 있습니다.";
      }
    } finally {
      clearTimeout(timeout);
      if (currentSession === session) {
        pending = undefined;
        byId("refresh").disabled = false;
        byId("connect").disabled = false;
        if (connected && !document.hidden) timer = setTimeout(refresh, 5000);
      }
    }
  }

  byId("login").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (byId("connect").disabled) return;
    byId("connect").disabled = true;
    const username = byId("username").value.trim();
    const password = byId("password").value;
    try {
      const response = await fetch("/dashboard/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Meetive-Dashboard": "1",
        },
        body: JSON.stringify({ username, password }),
        credentials: "same-origin",
        cache: "no-store",
      });
      byId("password").value = "";
      if (response.status === 401) {
        showError("아이디 또는 비밀번호를 확인해 주세요.");
        return;
      }
      if (response.status === 429) {
        showError("로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.");
        return;
      }
      if (response.status === 503) {
        showError("서버에 대시보드 로그인 계정이 설정되지 않았습니다.");
        return;
      }
      if (!response.ok) throw new Error("login");
      connected = true;
      byId("error").hidden = true;
      await refresh();
    } catch {
      byId("password").value = "";
      showError(
        "로그인 요청을 처리하지 못했습니다. 서버 연결을 확인해 주세요.",
      );
    } finally {
      byId("connect").disabled = false;
    }
  });
  byId("refresh").addEventListener("click", refresh);
  byId("logout").addEventListener("click", logout);
  document.addEventListener("visibilitychange", () => {
    clearTimeout(timer);
    if (!document.hidden && connected && snapshot) refresh();
  });
  refresh();
})();
