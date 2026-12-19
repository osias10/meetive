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
            # ownership as uncertain when overlap context was sent.
            raw.append(SttSegment(start_sample=input_start, end_sample=input_end,
                                  text=full_text, timing_precision_ms=1000, needs_review=True))
            owned.append(SttSegment(start_sample=request.owned_start_sample,
                                    end_sample=request.owned_end_sample, text=full_text.strip(),
                                    timing_precision_ms=1000, needs_review=True))
    elif parts != []:
        raise invalid_output()
    return TranscriptionOutput(owned, raw)


class RemoteWhisperStt:
    def __init__(self, settings: Settings):
        self.settings = settings
        base = settings.whisper_url.rstrip("/")
        self.url = (base[:-3] if base.lower().endswith("/v1") else base) + "/v1/audio/transcriptions"
        self.info = ModelInfo(engine="openai-compatible/audio-transcriptions",
                              model=settings.stt_model_name, revision=settings.stt_revision or "unknown")
        self.ready = True  # Configured endpoint; request failures are reported per job.
        self.client = httpx.AsyncClient(timeout=settings.request_timeout,
                                        follow_redirects=False, trust_env=False)

    async def close(self):
        await self.client.aclose()

    async def _post(self, wav: bytes, request: SttStart, format: str) -> object:
        data = {"model": self.settings.stt_model_name, "language": request.language,
                "response_format": format, "temperature": "0"}
        if format == "verbose_json":
            data["timestamp_granularities[]"] = "segment"
        prompt = glossary_prompt(request.glossary)
        if prompt:
            data["prompt"] = prompt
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
                    # Never pass upstream text to the desktop client or logs.
                    if (format == "verbose_json" and response.status_code in {400, 422} and
                            any(name in str(result).lower() for name in
                                ("response_format", "verbose_json", "timestamp_granularit"))):
                        return None
                    raise ServiceError("STT_UNAVAILABLE", "Whisper 서버 요청에 실패했습니다.", 503, True)
                return result
        except httpx.HTTPError:
            raise ServiceError("STT_UNAVAILABLE", "Whisper 서버에 연결하지 못했습니다.", 503, True) from None

    async def transcribe(self, pcm: bytes, request: SttStart) -> TranscriptionOutput:
        wav = wav_bytes(pcm)
        result = await self._post(wav, request, "verbose_json")
        if result is None:
            result = await self._post(wav, request, "json")
        return mapped_output(result, request)
