"""Adapter from Meetive's PCM job protocol to an OpenAI-compatible Whisper API."""

import json
import math
import struct

import httpx

from .contracts import ModelInfo, SAMPLE_RATE, SttSegment, SttStart
from .engines import TranscriptionOutput
from .errors import ServiceError
from .settings import Settings


MAX_RESPONSE_BYTES = 2_097_152


def wav_bytes(pcm: bytes) -> bytes:
    # 16 kHz, mono, signed 16-bit little-endian PCM.
    return (b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " +
            struct.pack("<IHHIIHH", 16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16) +
            b"data" + struct.pack("<I", len(pcm)) + pcm)


def glossary_prompt(terms: list[str]) -> str:
    selected = []
    words = 0
    for raw in terms:
        term = " ".join(raw.split())
        count = len(term.split())
        if not term:
            continue
        if words + count > 40 or len(", ".join(selected + [term])) > 200:
            break
        selected.append(term)
        words += count
    return ", ".join(selected)


def invalid_output() -> ServiceError:
    return ServiceError("INVALID_MODEL_OUTPUT", "Whisper 응답 형식이 올바르지 않습니다.", 502, True)


def owned_pcm(pcm: bytes, request: SttStart) -> bytes:
    start = request.owned_start_sample - request.input_start_sample
    end = request.owned_end_sample - request.input_start_sample
    return pcm[start * 2:end * 2]


def mapped_output(value: object, request: SttStart) -> TranscriptionOutput:
    if not isinstance(value, dict):
        raise invalid_output()
    parts = value.get("segments")
    full_text = value.get("text")
    if parts is not None and (not isinstance(parts, list) or len(parts) > 1000):
        raise invalid_output()
    if full_text is not None and not isinstance(full_text, str):
        raise invalid_output()
    owned, raw = [], []
    input_start = request.input_start_sample
    input_end = input_start + request.sample_count
    if parts:
        for part in parts:
            if not isinstance(part, dict) or not isinstance(part.get("text"), str):
                raise invalid_output()
            text = part["text"]
            begin, finish = part.get("start"), part.get("end")
            if (isinstance(begin, bool) or isinstance(finish, bool) or
                    not isinstance(begin, (int, float)) or not isinstance(finish, (int, float)) or
                    not math.isfinite(begin) or not math.isfinite(finish) or
                    begin < 0 or finish <= begin or len(text) > 4000):
                raise invalid_output()
            if not text.strip():
                continue
            start = input_start + round(begin * SAMPLE_RATE)
            end = input_start + round(finish * SAMPLE_RATE)
            clipped_start, clipped_end = max(input_start, start), min(input_end, end)
            crossing = start < request.owned_start_sample or end > request.owned_end_sample
            if clipped_end > clipped_start:
                raw.append(SttSegment(start_sample=clipped_start, end_sample=clipped_end,
                                      text=text, timing_precision_ms=1000, needs_review=crossing))
            owned_start, owned_end = max(request.owned_start_sample, start), min(request.owned_end_sample, end)
            if owned_end > owned_start:
                owned.append(SttSegment(start_sample=owned_start, end_sample=owned_end,
                                        text=text.strip(), timing_precision_ms=1000, needs_review=crossing))
    elif isinstance(full_text, str):
        if len(full_text) > 4000:
            raise invalid_output()
        if full_text.strip():
            # Plain JSON has no timestamps. Keep the whole text and flag its
            # ownership as uncertain only when overlap context was sent.
            context = (input_start < request.owned_start_sample or
                       input_end > request.owned_end_sample)
            raw.append(SttSegment(start_sample=input_start, end_sample=input_end,
                                  text=full_text, timing_precision_ms=1000, needs_review=context))
            owned.append(SttSegment(start_sample=request.owned_start_sample,
                                    end_sample=request.owned_end_sample, text=full_text.strip(),
                                    timing_precision_ms=1000, needs_review=context))
    elif parts != []:
        raise invalid_output()
    return TranscriptionOutput(owned, raw)


# Upstream 400/422 bodies are matched only against these fixed words; their text
# is never forwarded to the desktop client or logs.
FORMAT_WORDS = ("response_format", "verbose_json", "timestamp_granularit")
LENGTH_WORDS = ("long", "length", "exceed", "maximum", "too many", "token")


class _Rejected(Exception):
    def __init__(self, reason: str):
        super().__init__()
        self.reason = reason


# APIs reject very short clips (OpenAI: under 0.1 s). A tail unit after a stop can
# be a few milliseconds long, so pad with silence rather than neighbouring speech.
MIN_UPLOAD_SAMPLES = 8000


def trimmed(pcm: bytes, request: SttStart) -> tuple[bytes, SttStart]:
    # Text-only results cannot be trimmed by timestamp; send the owned range only.
    audio = owned_pcm(pcm, request)
    target = request.model_copy(update={"input_start_sample": request.owned_start_sample,
                                        "sample_count": len(audio) // 2})
    return audio + bytes(max(0, MIN_UPLOAD_SAMPLES * 2 - len(audio))), target


class RemoteWhisperStt:
    def __init__(self, settings: Settings):
        self.settings = settings
        base = settings.whisper_url.rstrip("/")
        self.url = (base[:-3] if base.lower().endswith("/v1") else base) + "/v1/audio/transcriptions"
        self.info = ModelInfo(engine="openai-compatible/audio-transcriptions",
                              model=settings.stt_model_name, revision=settings.stt_revision or "unknown")
        self.ready = True  # Configured endpoint; request failures are reported per job.
        # Options the server accepted so far. WHISPER_FORMAT=json starts with the
        # minimal Wyoming-compatible request: file, model, language, response_format=json.
        auto = settings.whisper_format != "json"
        self.timestamps = self.temperature = self.prompt = auto
        self.client = httpx.AsyncClient(timeout=settings.request_timeout,
                                        follow_redirects=False, trust_env=False)

    async def close(self):
        await self.client.aclose()

    async def _post(self, wav: bytes, request: SttStart, *, timestamps: bool,
                    temperature: bool, prompt: bool) -> dict:
        data = {"model": self.settings.stt_model_name, "language": request.language,
                "response_format": "verbose_json" if timestamps else "json"}
        if timestamps:
            data["timestamp_granularities[]"] = "segment"
        if temperature:
            data["temperature"] = "0"
        if prompt and (text := glossary_prompt(request.glossary)):
            data["prompt"] = text
        optional = timestamps or temperature or "prompt" in data
        headers = {"Accept": "application/json"}
        if self.settings.whisper_key:
            headers["Authorization"] = "Bearer " + self.settings.whisper_key
        try:
            async with self.client.stream("POST", self.url, headers=headers, data=data,
                                          files={"file": ("audio.wav", wav, "audio/wav")}) as response:
                if 300 <= response.status_code < 400:
                    raise ServiceError("STT_UNAVAILABLE", "Whisper 서버가 요청을 리디렉션했습니다.", 503, True)
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(chunks) + len(chunk) > MAX_RESPONSE_BYTES:
                        raise invalid_output()
                    chunks.extend(chunk)
                try:
                    result = json.loads(chunks)
                except (ValueError, UnicodeError):
                    raise invalid_output() from None
                if response.status_code != 200:
                    if optional and response.status_code in {400, 422}:
                        raise _Rejected(str(result).lower())
                    raise ServiceError("STT_UNAVAILABLE", "Whisper 서버 요청에 실패했습니다.", 503, True)
                if not isinstance(result, dict):
                    raise invalid_output()
                return result
        except httpx.HTTPError:
            raise ServiceError("STT_UNAVAILABLE", "Whisper 서버에 연결하지 못했습니다.", 503, True) from None

    async def transcribe(self, pcm: bytes, request: SttStart) -> TranscriptionOutput:
        prompt = self.prompt
        for _ in range(4):
            timestamps, temperature = self.timestamps, self.temperature
            audio, target = (pcm, request) if timestamps else trimmed(pcm, request)
            try:
                result = await self._post(wav_bytes(audio), target, timestamps=timestamps,
                                          temperature=temperature, prompt=prompt)
            except _Rejected as rejected:
                reason = rejected.reason
                if temperature and "temperature" in reason:
                    # Wyoming-style bridge. Use the minimal request until restart.
                    self.timestamps = self.temperature = self.prompt = prompt = False
                elif timestamps and any(word in reason for word in FORMAT_WORDS):
                    # e.g. gpt-4o-transcribe: plain JSON, but keep the glossary.
                    self.timestamps = False
                elif prompt and "prompt" in reason:
                    # A long glossary affects only this meeting. Unsupported prompts stay off.
                    prompt = False
                    if not any(word in reason for word in LENGTH_WORDS):
                        self.prompt = False
                else:
                    raise ServiceError("STT_UNAVAILABLE", "Whisper 서버 요청에 실패했습니다.", 503, True) from None
                continue
            text = result.get("text")
            if timestamps and not result.get("segments") and isinstance(text, str) and text.strip():
                # The server ignored verbose_json. Never store neighbouring seconds as owned text.
                self.timestamps = False
                if target.input_start_sample != target.owned_start_sample or \
                        target.input_start_sample + target.sample_count != target.owned_end_sample:
                    continue
            return mapped_output(result, target)
        raise ServiceError("STT_UNAVAILABLE", "Whisper 서버 요청에 실패했습니다.", 503, True)
