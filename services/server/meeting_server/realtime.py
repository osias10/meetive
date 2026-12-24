"""One bounded utterance per upstream connection. No transcript cache on the server."""

import asyncio
import base64
import json
import struct
from collections.abc import AsyncIterable, Awaitable, Callable
from urllib.parse import urlencode, urlsplit

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from .contracts import MAX_SAMPLES, ModelInfo, SttStart
from .errors import ServiceError
from .settings import Settings
from .whisper_remote import invalid_output, mapped_output, trimmed


class _Connection(connect):
    # A redirect must never receive the provider credential or microphone data.
    def process_redirect(self, exc):
        return exc


class _Resampler:
    """Interpolate PCM16LE 16 -> 24 kHz with continuous phase across frames."""

    def __init__(self):
        self.previous = None
        self.phase = 0

    def push(self, pcm):
        values = []
        for (sample,) in struct.iter_unpack("<h", pcm):
            if self.previous is not None:
                while self.phase < 3:
                    values.append((self.previous * (3 - self.phase) + sample * self.phase) // 3)
                    self.phase += 2
                self.phase -= 3
            self.previous = sample
        return struct.pack(f"<{len(values)}h", *values)

    def flush(self):
        return struct.pack("<h", self.previous) * (2 if self.phase == 0 else 1)


class RealtimeStt:
    ready = True

    def __init__(self, settings: Settings):
        self.settings = settings
        self.openai = settings.realtime_protocol == "openai"
        self.info = ModelInfo(engine=settings.realtime_protocol + "/realtime",
                              model=settings.realtime_model, revision="unknown")
        base = urlsplit(settings.realtime_url or settings.whisper_url)
        path = base.path.rstrip("/")
        if not path.endswith("/v1"):
            path += "/v1"
        query = {"intent": "transcription"} if self.openai else {"model": self.info.model}
        self.url = base._replace(scheme="wss" if base.scheme == "https" else "ws",
                                 path=path + "/realtime", query=urlencode(query)).geturl()
        key = settings.realtime_key or (settings.whisper_key if not settings.realtime_url else "")
        self.headers = {"Authorization": "Bearer " + key} if key else {}

    async def transcribe(self, pcm: bytes, request: SttStart):
        audio, target = trimmed(pcm, request)

        async def frames():
            for offset in range(0, len(audio), 16000):
                yield audio[offset:offset + 16000]

        text, _ = await self.stream(frames())
        return mapped_output({"text": text}, target)

    async def stream(self, frames: AsyncIterable[bytes],
                     partial: Callable[[str], Awaitable[None]] | None = None) -> tuple[str, int]:
        try:
            async with asyncio.timeout(self.settings.request_timeout):
                async with _Connection(self.url, additional_headers=self.headers, proxy=None,
                                       compression=None, max_size=65536, open_timeout=6, close_timeout=1) as ws:
                    return await self._exchange(ws, frames, partial)
        except (TimeoutError, OSError, WebSocketException, ValueError, RecursionError):
            raise ServiceError("STT_UNAVAILABLE", "실시간 인식 서버에 연결하지 못했습니다.", 503, True) from None

    async def _exchange(self, ws, frames, partial):
        async def send(kind, **fields):
            await ws.send(json.dumps({"type": kind, **fields}))

        async def receive():
            raw = await ws.recv()
            if not isinstance(raw, str):
                raise invalid_output()
            event = json.loads(raw)
            if not isinstance(event, dict) or not isinstance(event.get("type"), str):
                raise invalid_output()
            if event["type"] in {"error", "conversation.item.input_audio_transcription.failed"}:
                raise ServiceError("STT_UNAVAILABLE", "실시간 인식 요청에 실패했습니다.", 503, True)
            return event

        async with asyncio.timeout(6):
            if (await receive())["type"] != "session.created":
                raise invalid_output()
            if self.openai:
                await send("session.update", session={"type": "transcription", "audio": {"input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "transcription": {"model": self.info.model}, "turn_detection": None,
                }}})
                if (await receive())["type"] != "session.updated":
                    raise invalid_output()
            else:
                await send("session.update", model=self.info.model)
                await send("input_audio_buffer.commit")

        count = 0
        ended = False

        async def append(data):
            if data:
                await send("input_audio_buffer.append", audio=base64.b64encode(data).decode("ascii"))

        async def upload():
            nonlocal count, ended
            resampler = _Resampler() if self.openai else None
            async for pcm in frames:
                count += len(pcm) // 2
                if not pcm or len(pcm) % 2 or len(pcm) > 16000 or count > MAX_SAMPLES:
                    raise ValueError("Invalid PCM")
                await append(resampler.push(pcm) if resampler else pcm)
            if not count:
                raise ValueError("Empty PCM")
            if resampler:
                await append(resampler.flush())
            ended = True
            await send("input_audio_buffer.commit", **({} if self.openai else {"final": True}))

        async def download():
            text = ""
            item = None
            committed = False
            final = None
            for _ in range(4096):
                event = await receive()
                kind = event["type"]
                if self.openai:
                    if kind not in {"input_audio_buffer.committed",
                                    "conversation.item.input_audio_transcription.delta",
                                    "conversation.item.input_audio_transcription.completed"}:
                        continue
                    identity = event.get("item_id")
                    if (not isinstance(identity, str) or not identity or (item and item != identity)
                            or event.get("content_index", 0) != 0):
                        raise invalid_output()
                    item = identity
                    if kind == "input_audio_buffer.committed":
                        if not ended or committed:
                            raise invalid_output()
                        committed = True
                        if final is not None:
                            return final
                        continue
                elif kind not in {"transcription.delta", "transcription.done"}:
                    continue
                if kind.endswith(".delta"):
                    delta = event.get("delta")
                    if not isinstance(delta, str) or len(text) + len(delta) > 4000:
                        raise invalid_output()
                    text += delta
                    if partial and delta:
                        await partial(text)
                    continue
                final = event.get("transcript" if self.openai else "text")
                if not ended or not isinstance(final, str) or len(final) > 4000:
                    raise invalid_output()
                if not self.openai or committed:
                    return final
            raise invalid_output()

        tasks = [asyncio.create_task(upload()), asyncio.create_task(download())]
        try:
            _, text = await asyncio.gather(*tasks)
            return text, count
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
