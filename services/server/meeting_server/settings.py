import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit


def secret(name: str) -> str:
    filename = os.environ.get(name + "_FILE")
    return Path(filename).read_text(encoding="utf-8").strip() if filename else os.environ.get(name, "").strip()


def positive_int(name: str, default: int) -> int:
    value = os.environ.get(name, "").strip()
    if not value:
        return default
    try:
        number = int(value)
    except ValueError:
        raise ValueError(f"{name} must be a positive integer") from None
    if number <= 0:
        raise ValueError(f"{name} must be a positive integer")
    return number


@dataclass(frozen=True)
class Settings:
    api_keys: tuple[str, ...]
    mock: bool = False
    role: str = "all"
    stt_model_path: str = ""
    stt_model_name: str = "large-v3-turbo"
    stt_revision: str = ""
    stt_device: str = "cuda"
    stt_compute: str = "float16"
    whisper_url: str = ""
    whisper_key: str = ""
    whisper_format: str = "auto"
    realtime_url: str = ""
    realtime_model: str = ""
    realtime_key: str = ""
    realtime_protocol: str = "vllm"
    realtime_max_sessions: int = 2
    # With both APIs configured, wait this long for Audio before using Realtime.
    # Audio (<= 85 s) + Realtime (request_timeout 90 s) stays under the desktop's 180 s.
    whisper_fallback_timeout: float = 30.0
    summary_model: str = "meeting-summary"
    summary_revision: str = ""
    summary_model_path: str = ""
    vllm_url: str = "http://127.0.0.1:8002"
    vllm_key: str = ""
    own_vllm: bool = False
    llm_url: str = ""
    llm_key: str = ""
    llm_tokenize: bool = False
    stt_url: str = "http://stt:8000"
    summary_url: str = "http://summary:8000"
    internal_key: str = ""
    dashboard_user: str = ""
    dashboard_password: str = ""
    dashboard_cookie_secure: bool = True
    input_max_tokens: int = 6000
    summary_max_tokens: int = 1024
    summary_context_tokens: int = 8192
    request_timeout: float = 90.0
    websocket_timeout: float = 30.0
    max_body_bytes: int = 1_048_576

    def __post_init__(self):
        if not self.api_keys or any(len(key) < 16 for key in self.api_keys):
            raise ValueError("Configure API keys with at least 16 characters")
        if self.role not in {"all", "gateway", "stt", "summary"}:
            raise ValueError("Unknown service role")
        if self.input_max_tokens + self.summary_max_tokens > self.summary_context_tokens:
            raise ValueError("LLM_MAX_INPUT_TOKENS + LLM_MAX_TOKENS must not exceed LLM_CONTEXT_TOKENS")
        if self.role == "gateway" and len(self.internal_key) < 16:
            raise ValueError("Gateway requires an internal key")
        if bool(self.dashboard_user) != bool(self.dashboard_password):
            raise ValueError("Configure both dashboard username and password")
        if self.dashboard_user and (len(self.dashboard_user) > 64 or
                                    any(char.isspace() or ord(char) < 32 for char in self.dashboard_user)):
            raise ValueError("Dashboard username must be at most 64 characters without whitespace")
        if self.dashboard_password and (len(self.dashboard_password) < 16 or len(self.dashboard_password) > 1024 or
                                        any(ord(char) < 32 or ord(char) == 127 for char in self.dashboard_password)):
            raise ValueError("Dashboard password must be 16-1024 printable characters")
        if self.llm_url and self.own_vllm:
            raise ValueError("Choose external LLM or owned vLLM, not both")
        if not self.mock and self.role in {"all", "summary"} and not (self.own_vllm or self.llm_url):
            raise ValueError("Configure LLM_BASE_URL or an owned vLLM service")
        if self.whisper_format not in {"auto", "json"}:
            raise ValueError("WHISPER_FORMAT must be auto or json")
        if self.realtime_protocol not in {"vllm", "openai"}:
            raise ValueError("REALTIME_PROTOCOL must be vllm or openai")
        if not 1 <= self.realtime_max_sessions <= 64:
            raise ValueError("REALTIME_MAX_SESSIONS must be between 1 and 64")
        if not 5 <= self.whisper_fallback_timeout <= 85:
            raise ValueError("WHISPER_FALLBACK_TIMEOUT must be between 5 and 85 seconds")
        if self.realtime_url and not self.realtime_model:
            raise ValueError("Configure REALTIME_MODEL")
        if self.realtime_model and (not (self.realtime_url or self.whisper_url)
                                    or not self.realtime_model.strip() or len(self.realtime_model) > 512):
            raise ValueError("Configure a Realtime API endpoint and model")
        for name, value, endpoint in (
            ("WHISPER_BASE_URL", self.whisper_url, "/v1/audio/transcriptions"),
            ("REALTIME_BASE_URL", self.realtime_url, "/v1/realtime"),
            ("LLM_BASE_URL", self.llm_url, "/v1/chat/completions"),
        ):
            if not value:
                continue
            parsed = urlsplit(value)
            if (parsed.scheme not in {"http", "https"} or not parsed.hostname or
                    parsed.username or parsed.password or parsed.query or parsed.fragment or
                    parsed.path.rstrip("/").endswith(endpoint) or
                    any(char.isspace() or ord(char) < 32 for char in value) or "\\" in value):
                raise ValueError(f"{name} must be an HTTP(S) API base URL without credentials or query")
            try:
                parsed.port
            except ValueError:
                raise ValueError(f"{name} has an invalid port") from None
        for name, key in (("WHISPER_API_KEY", self.whisper_key), ("LLM_API_KEY", self.llm_key),
                          ("REALTIME_API_KEY", self.realtime_key)):
            if len(key) > 4096 or any(ord(char) < 32 or ord(char) == 127 for char in key):
                raise ValueError(f"{name} contains invalid characters")
        if not self.mock and self.role in {"all", "stt"} and not (self.whisper_url or self.realtime_model):
            # The local faster-whisper engine needs a mounted model; CPU images have none.
            if not self.stt_model_path:
                raise ValueError("Configure WHISPER_BASE_URL or REALTIME_MODEL")
            if not self.stt_revision:
                raise ValueError("Pin STT model revision")
        if not self.mock and self.role in {"all", "summary"} and self.own_vllm and not self.summary_revision:
            raise ValueError("Pin summary model revision")
        if not self.mock and self.role in {"all", "summary"} and self.own_vllm and len(self.vllm_key) < 16:
            raise ValueError("Configure a private vLLM API key")
        if self.llm_url and (not self.summary_model.strip() or len(self.summary_model) > 256):
            raise ValueError("Configure SUMMARY_MODEL_NAME for the external LLM")

    @classmethod
    def from_env(cls):
        return cls(
            api_keys=tuple(key.strip() for key in secret("MEETIVE_API_KEYS").splitlines() if key.strip()),
            mock=os.environ.get("MEETIVE_MOCK", "0") == "1",
            role=os.environ.get("MEETIVE_ROLE", "all"),
            stt_model_path=os.environ.get("STT_MODEL_PATH", ""),
            stt_model_name=os.environ.get("STT_MODEL_NAME", "large-v3-turbo"),
            stt_revision=os.environ.get("STT_MODEL_REVISION", ""),
            stt_device=os.environ.get("STT_DEVICE", "cuda"),
            stt_compute=os.environ.get("STT_COMPUTE_TYPE", "float16"),
            whisper_url=os.environ.get("WHISPER_BASE_URL", "").rstrip("/"),
            whisper_key=secret("WHISPER_API_KEY"),
            whisper_format=os.environ.get("WHISPER_FORMAT", "auto"),
            realtime_url=os.environ.get("REALTIME_BASE_URL", "").strip().rstrip("/"),
            realtime_model=os.environ.get("REALTIME_MODEL", "").strip(),
            realtime_protocol=os.environ.get("REALTIME_PROTOCOL", "vllm"),
            realtime_key=secret("REALTIME_API_KEY"),
            realtime_max_sessions=positive_int("REALTIME_MAX_SESSIONS", cls.realtime_max_sessions),
            whisper_fallback_timeout=positive_int("WHISPER_FALLBACK_TIMEOUT", int(cls.whisper_fallback_timeout)),
            summary_model_path=os.environ.get("SUMMARY_MODEL_PATH", ""),
            summary_model=os.environ.get("SUMMARY_MODEL_NAME", "meeting-summary"),
            summary_revision=os.environ.get("SUMMARY_MODEL_REVISION", ""),
            vllm_key=secret("VLLM_API_KEY"),
            own_vllm=os.environ.get("MEETIVE_OWN_VLLM", "0") == "1",
            llm_url=os.environ.get("LLM_BASE_URL", "").strip().rstrip("/"),
            llm_key=secret("LLM_API_KEY"),
            llm_tokenize=os.environ.get("LLM_TOKENIZE", "0") == "1",
            input_max_tokens=positive_int("LLM_MAX_INPUT_TOKENS", cls.input_max_tokens),
            summary_max_tokens=positive_int("LLM_MAX_TOKENS", cls.summary_max_tokens),
            summary_context_tokens=positive_int("LLM_CONTEXT_TOKENS", cls.summary_context_tokens),
            stt_url=os.environ.get("STT_BASE_URL", "http://stt:8000"),
            summary_url=os.environ.get("SUMMARY_BASE_URL", "http://summary:8000"),
            internal_key=secret("MEETIVE_INTERNAL_KEY"),
            dashboard_user=os.environ.get("MEETIVE_DASHBOARD_USER", "").strip(),
            dashboard_password=secret("MEETIVE_DASHBOARD_PASSWORD"),
            dashboard_cookie_secure=os.environ.get("MEETIVE_DASHBOARD_COOKIE_SECURE", "1") != "0",
        )
