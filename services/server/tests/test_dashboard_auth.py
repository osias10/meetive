from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from meeting_server.app import create_app
from meeting_server.settings import Settings


POST_HEADERS = {"X-Meetive-Dashboard": "1"}


def login(client, username="admin", password="test-password-not-for-production", headers=None):
    return client.post("/dashboard/login", json={"username": username, "password": password},
                       headers=headers or POST_HEADERS)


def test_dashboard_login_session_is_scoped_to_status_and_logout_revokes_it(settings, summary_request):
    with TestClient(create_app(settings)) as client:
        assert client.get("/v1/status").status_code == 401
        assert login(client, password="wrong-password-value").status_code == 401
        response = login(client)
        assert response.status_code == 200 and response.json() == {"authenticated": True}
        cookie = response.headers["set-cookie"]
        assert "HttpOnly" in cookie and "SameSite=strict" in cookie and "Max-Age=43200" in cookie
        assert "Path=/" in cookie and "Secure" not in cookie
        assert settings.dashboard_password not in response.text
        assert client.get("/v1/status").status_code == 200
        assert client.get("/v1/capabilities").status_code == 401
        assert client.post("/v1/summary", json=summary_request).status_code == 401
        assert client.get("/v1/status", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.post("/dashboard/logout", headers=POST_HEADERS).json() == {"authenticated": False}
        assert client.get("/v1/status").status_code == 401


def test_dashboard_session_survives_page_reload_but_not_server_restart(settings):
    with TestClient(create_app(settings)) as client:
        assert login(client).status_code == 200
        saved_cookie = client.cookies.get("meetive_dashboard_session")
        assert saved_cookie
        assert client.get("/dashboard").status_code == 200
        assert client.get("/v1/status").status_code == 200
    with TestClient(create_app(settings)) as restarted:
        restarted.cookies.set("meetive_dashboard_session", saved_cookie)
        assert restarted.get("/v1/status").status_code == 401


def test_dashboard_password_is_validated_and_not_required_for_api_keys(settings):
    with pytest.raises(ValueError, match="both dashboard"):
        replace(settings, dashboard_password="")
    with pytest.raises(ValueError, match="16-1024"):
        replace(settings, dashboard_password="short")
    with TestClient(create_app(replace(settings, dashboard_user="", dashboard_password=""))) as client:
        response = login(client)
        assert response.status_code == 503
        assert client.get("/v1/status", headers={"Authorization": "Bearer " + settings.api_keys[0]}).status_code == 200


def test_dashboard_cookie_is_secure_by_default(settings):
    with TestClient(create_app(replace(settings, dashboard_cookie_secure=True))) as client:
        response = login(client)
        assert "Secure" in response.headers["set-cookie"]


def test_dashboard_post_requires_custom_header_and_same_origin(settings):
    with TestClient(create_app(settings)) as client:
        assert login(client, headers={"Origin": "http://testserver"}).status_code == 400
        assert login(client, headers={**POST_HEADERS, "Origin": "https://other.example"}).status_code == 403
        assert login(client, headers={**POST_HEADERS, "Origin": "http://testserver"}).status_code == 200
        assert client.post("/dashboard/logout").status_code == 400
        assert client.get("/v1/status").status_code == 200


def test_dashboard_limits_login_attempts_and_does_not_echo_credentials(settings):
    with TestClient(create_app(settings)) as client:
        for _ in range(5):
            response = login(client, username="unknown-user", password="PRIVATE_PASSWORD_INPUT")
            assert response.status_code == 401
            assert "PRIVATE_PASSWORD_INPUT" not in response.text
            assert settings.dashboard_user not in response.text
        response = login(client)
        assert response.status_code == 429 and response.headers["retry-after"] == "60"
        assert "PRIVATE_PASSWORD_INPUT" not in response.text


def test_dashboard_rejects_large_or_malformed_login_body(settings):
    with TestClient(create_app(settings)) as client:
        response = client.post("/dashboard/login", headers={**POST_HEADERS, "Content-Type": "application/json"},
                               content=b"X" * 4097)
        assert response.status_code == 413
        response = client.post("/dashboard/login", headers={**POST_HEADERS, "Content-Type": "application/json"},
                               content=b'{"username":"admin","password":123}')
        assert response.status_code == 400


def test_dashboard_password_can_be_loaded_from_secret_file(monkeypatch, tmp_path):
    password = "file-secret-password-for-test"
    path = tmp_path / "dashboard_password.txt"
    path.write_text(password + "\n", encoding="utf-8")
    monkeypatch.setenv("MEETIVE_MOCK", "1")
    monkeypatch.setenv("MEETIVE_API_KEYS", "test-key-not-for-production")
    monkeypatch.setenv("MEETIVE_DASHBOARD_USER", "admin")
    monkeypatch.setenv("MEETIVE_DASHBOARD_PASSWORD_FILE", str(path))
    settings = Settings.from_env()
    assert settings.dashboard_password == password
    with TestClient(create_app(settings)) as client:
        assert login(client, password=password).status_code == 200
