import os

import uvicorn


def main():
    # A single process owns admission. Do not run uvicorn --workers N here.
    # The inference containers use logging:none. Application errors never
    # include content and upstream model stdout/stderr is discarded.
    uvicorn.run(
        "meeting_server.app:create_app", factory=True,
        host=os.environ.get("MEETIVE_HOST", "127.0.0.1"),
        port=int(os.environ.get("MEETIVE_PORT", "8000")), workers=1,
        ws="websockets-sansio",
        access_log=False, log_level="critical", proxy_headers=False,
        ws_max_size=1_048_576, ws_max_queue=2, ws_ping_interval=10, ws_ping_timeout=30,
        timeout_graceful_shutdown=120,
    )


if __name__ == "__main__":
    main()
