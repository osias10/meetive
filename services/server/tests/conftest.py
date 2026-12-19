import pytest

from meeting_server.settings import Settings


@pytest.fixture
def settings():
    return Settings(api_keys=("test-key-not-for-production",), mock=True,
                    dashboard_user="admin", dashboard_password="test-password-not-for-production",
                    dashboard_cookie_secure=False)


@pytest.fixture
def headers():
    return {"Authorization": "Bearer test-key-not-for-production"}


@pytest.fixture
def stt_start():
    return {
        "type": "start", "job_id": "job-1", "attempt_generation": 1, "stream_id": "stream-1",
        "purpose": "final", "sample_rate": 16000, "input_start_sample": 0,
        "owned_start_sample": 0, "owned_end_sample": 16000, "sample_count": 16000,
        "language": "ko", "glossary": [],
    }


@pytest.fixture
def summary_request():
    return {
        "request_id": "request-1", "mode": "live", "segments": [
            {"id": "segment-1", "revision": 1, "text": "다음 주에는 오류를 다시 확인하자.", "start_sample": 0, "end_sample": 16000},
        ], "items": [], "meeting_date": "2026-10-10", "timezone": "Asia/Seoul", "glossary": [],
    }
