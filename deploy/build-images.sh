#!/bin/sh
# Build the services defined by Compose without starting containers.
set -eu

usage() {
    echo "Usage: sh build-images.sh [cpu|gpu|mock] [--pull] [--no-cache]"
}

mode=cpu
case ${1-} in
    cpu|gpu|mock) mode=$1; shift ;;
    -h|--help) usage; exit 0 ;;
esac
for option in "$@"; do
    case "$option" in
        --pull|--no-cache) ;;
        *) usage >&2; exit 2 ;;
    esac
done

if ! command -v docker >/dev/null 2>&1; then
    echo "Docker CLI with Docker Compose is required." >&2
    exit 127
fi

CDPATH='' cd -P "$(dirname "$0")"
case "$mode" in
    cpu)  compose=compose.cpu.yaml;  env_file=.env.cpu ;;
    gpu)  compose=compose.yaml;      env_file=.env ;;
    mock) compose=compose.mock.yaml; env_file='' ;;
esac

set -- -f "$compose" build "$@"
if [ -n "$env_file" ]; then
    # Compose interpolates runtime settings even for a build.
    if [ ! -f "$env_file" ]; then
        env_file="$env_file.example"
        echo "Using $env_file for this build only."
    fi
    set -- --env-file "$env_file" "$@"
fi
echo "Building Meetive images with $compose"
exec docker compose "$@"
