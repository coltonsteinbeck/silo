#!/bin/bash
set -e

echo "Setting up Silo..."

command -v bun >/dev/null 2>&1 || { echo "Bun required. Install from https://bun.sh"; exit 1; }

have_cmd() {
    command -v "$1" >/dev/null 2>&1
}

SKIP_DB=${SKIP_DB:-0}
COMPOSE_CMD=""

if [ "$SKIP_DB" != "1" ]; then
    if have_cmd docker; then
        if docker compose version >/dev/null 2>&1; then
            COMPOSE_CMD="docker compose"
        elif have_cmd docker-compose; then
            COMPOSE_CMD="docker-compose"
        else
            echo "Docker detected, but Compose is missing. Install the Compose plugin or docker-compose."
            echo "Tip: on newer Docker versions, 'docker compose' is the expected command."
            exit 1
        fi
    elif have_cmd podman; then
        if have_cmd podman-compose; then
            COMPOSE_CMD="podman-compose"
        else
            echo "Podman detected, but podman-compose is missing. Install podman-compose or install Docker + Compose."
            exit 1
        fi
    else
        echo "Docker (or Podman) is required to run the local Postgres container."
        echo "Install Docker: https://docs.docker.com/engine/install/"
        echo "Or set SKIP_DB=1 to skip starting the database and migrations."
        exit 1
    fi
fi

echo "Installing dependencies..."
bash scripts/prepare-radio-runtime.sh

if [ ! -f .env ]; then
    echo "Creating .env file..."
    (umask 077 && cp .env.example .env)
    echo "Please edit .env with your API keys and tokens"
fi

if [ "$SKIP_DB" != "1" ]; then
    $COMPOSE_CMD up -d postgres
    ready=0
    for attempt in {1..30}; do
        if $COMPOSE_CMD exec -T postgres sh -c 'pg_isready -q -h "$HOSTNAME" -U silo -d silo'; then
            ready=1
            break
        fi
        sleep 1
    done
    if [ "$ready" != "1" ]; then
        echo "PostgreSQL did not become ready within 30 seconds." >&2
        exit 1
    fi
    bash scripts/migrate.sh --target local
fi

echo "Edit .env with your Discord and provider credentials, then run bun run dev:bot."
