from dataclasses import dataclass


@dataclass
class ServiceError(Exception):
    code: str
    message: str
    status: int = 400
    retryable: bool = False

    def payload(self) -> dict:
        return {"error": {"code": self.code, "message": self.message, "retryable": self.retryable}}


def invalid() -> ServiceError:
    # Do not include Pydantic errors: they can contain the submitted meeting text.
    return ServiceError("INVALID_REQUEST", "요청 형식 또는 범위가 올바르지 않습니다.")
