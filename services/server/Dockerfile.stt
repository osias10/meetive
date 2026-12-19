ARG PYTHON_BASE_IMAGE=python:3.12.12-slim-bookworm
FROM ${PYTHON_BASE_IMAGE}
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    MEETIVE_HOST=0.0.0.0 MEETIVE_PORT=8000
WORKDIR /app
COPY pyproject.toml /app/
COPY meeting_server /app/meeting_server
RUN python -m pip install --no-cache-dir . && useradd --uid 10001 --create-home app
USER 10001:10001
ENTRYPOINT ["python", "-m", "meeting_server.cli"]
