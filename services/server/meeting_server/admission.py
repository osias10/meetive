import asyncio
import time
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone

from .errors import ServiceError


class Inflight:
    """Single-event-loop admission, no hidden queue and no retained results.

    The engine task, rather than the disconnected HTTP/WS handler, owns the slot.
    """

    def __init__(self, maximum: int):
        self.maximum = maximum
        self.active: set[str] = set()
        self.tasks: set[asyncio.Task] = set()
        self.completed = 0
        self.failed = 0
        self.busy = 0
        self.duplicates = 0
        self.total_duration_ms = 0.0
        self.last_duration_ms: float | None = None
        self.last_finished_at: str | None = None
        self.last_outcome: str | None = None
        self.last_error_code: str | None = None

    def acquire(self, key: str) -> None:
        if key in self.active:
            self.duplicates += 1
            raise ServiceError("ALREADY_RUNNING", "같은 요청이 처리 중입니다.", 409, True)
        if len(self.active) >= self.maximum:
            self.busy += 1
            raise ServiceError("BUSY", "추론 자원이 사용 중입니다. 잠시 후 다시 시도하세요.", 429, True)
        self.active.add(key)

    def release(self, key: str) -> None:
        self.active.discard(key)

    def execute(self, key: str, action: Callable[[], Awaitable]):
        async def owned():
            started = time.monotonic()
            try:
                result = await action()
                self.completed += 1
                self.last_outcome = "success"
                self.last_error_code = None
                return result
            except BaseException as error:
                self.failed += 1
                self.last_outcome = "error"
                # Keep only known codes, never exception text, job IDs or inputs.
                code = error.code if isinstance(error, ServiceError) else "INFERENCE_FAILED"
                self.last_error_code = code if code in {
                    "STT_UNAVAILABLE", "SUMMARY_UNAVAILABLE", "INVALID_MODEL_OUTPUT",
                    "INPUT_TOO_LARGE", "SUMMARY_TRUNCATED", "STT_FAILED",
                } else "INFERENCE_FAILED"
                raise
            finally:
                self.last_duration_ms = round((time.monotonic() - started) * 1000, 1)
                self.total_duration_ms += self.last_duration_ms
                self.last_finished_at = datetime.now(timezone.utc).isoformat()
                self.release(key)

        task = asyncio.create_task(owned())
        self.tasks.add(task)

        def finished(done: asyncio.Task):
            self.tasks.discard(done)
            if not done.cancelled():
                done.exception()  # Consume failures after a client disconnects.

        task.add_done_callback(finished)
        return task

    def snapshot(self):
        count = self.completed + self.failed
        return {
            "active": len(self.active), "capacity": self.maximum,
            "completed": self.completed, "failed": self.failed,
            "busy": self.busy, "duplicates": self.duplicates,
            "average_duration_ms": round(self.total_duration_ms / count, 1) if count else None,
            "last_duration_ms": self.last_duration_ms, "last_finished_at": self.last_finished_at,
            "last_outcome": self.last_outcome, "last_error_code": self.last_error_code,
        }
