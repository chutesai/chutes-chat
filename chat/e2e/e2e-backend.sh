#!/usr/bin/env bash
# Starts the site API for the Playwright e2e suite (playwright.config.ts runs this as a webServer), serving the chat
# site only, in development mode with chat test mode. Everything is throwaway and isolated from a dev setup:
#   - a fresh SQLite database under the run directory, deleted and recreated on every run;
#   - a random credential key (chat grants are sealed with it) and the edge secret the chat Worker sends
#     (E2E_EDGE_SECRET, from playwright.config.ts; at least 32 characters);
#   - the model catalog read from chat/e2e/fixtures/model-catalog.json, so no request leaves the machine;
#   - uvicorn's working directory is the run directory, so the checkout's .env and local files are never read or
#     written.
# ENVIRONMENT=development + CHAT_ENABLE_TEST_LOGIN=true enable the test-mode sign-in and the X-Chutes-Chat-Test-Mode
# stubs. E2E_BACKEND_ENV names a file of extra KEY=value lines, read last.
#
# End-to-end encrypted inference (e2ee-e2e.spec.ts): the backend's stand-in for the Chutes API and its E2E v1 instances
# (the backend's tests/chat/e2e_stub/stub_chutes.py) runs beside it on E2E_STUB_PORT, with evidence signed under the
# chat's test root (chat/e2e/stub/attest_signer.py) and its behaviour switches in $RUN_DIR/stub-behaviour.json. Only the
# accounts of CHAT_E2E_INFERENCE_COHORT (the e2ee spec's) run inference in the browser; every other spec's account keeps
# the server path.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# The site API checkout with the chat routes (app/chat) and its uv environment (.venv): E2E_BACKEND_DIR, else a sibling
# checkout named chutes-website-api.
BACKEND="${E2E_BACKEND_DIR:-$ROOT/../chutes-website-api}"
if [ ! -d "$BACKEND/app" ]; then
  echo "e2e-backend: no site API checkout at $BACKEND; set E2E_BACKEND_DIR" >&2
  exit 1
fi
PORT="${E2E_BACKEND_PORT:-8340}"
FRONTEND_PORT="${E2E_FRONTEND_PORT:-8341}"
STUB_PORT="${E2E_STUB_PORT:-8343}"
RUN_DIR="${E2E_RUN_DIR:-/var/tmp/chutes-chat-e2e-$PORT}"
PYTHON="$BACKEND/.venv/bin/python"

if [ ! -x "$PYTHON" ]; then
  echo "e2e-backend: $PYTHON not found; run 'uv sync --locked --all-groups' in $BACKEND first" >&2
  exit 1
fi
if [ -z "${E2E_EDGE_SECRET:-}" ]; then
  echo "e2e-backend: E2E_EDGE_SECRET is not set (playwright.config.ts sets it)" >&2
  exit 1
fi

rm -rf "$RUN_DIR"
mkdir -p "$RUN_DIR/files"

# Nothing of a developer's environment reaches the run.
unset EDGE_SHARED_SECRET VMS_EDGE_SHARED_SECRET VMS_OAUTH_CLIENT_ID VMS_OAUTH_CLIENT_SECRET CHAT_OAUTH_CLIENT_ID \
  CHAT_OAUTH_CLIENT_SECRET CHAT_FILES_BUCKET CHAT_FILES_SIGNER CHAT_JOBS_SECRET CHAT_TEST_MODE K_SERVICE \
  GOOGLE_APPLICATION_CREDENTIALS

export DATABASE_URL="sqlite:///$RUN_DIR/e2e.db"
export CREDENTIAL_ENCRYPTION_KEY="$("$PYTHON" -I -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
export ENVIRONMENT=development
export COOKIE_SECURE=false
export WEBSITE_SITE_ENABLED=false
export CHAT_SITE_ORIGIN="http://localhost:$FRONTEND_PORT"
export CHAT_EDGE_SHARED_SECRET="$E2E_EDGE_SECRET"
export CHAT_ENABLE_TEST_LOGIN=true
export CHAT_MODEL_CATALOG_FILE="$ROOT/chat/e2e/fixtures/model-catalog.json"
export CHAT_FILE_STORAGE_DIR="$RUN_DIR/files"
# Web search is off (tools-e2e.spec.ts checks that the client shows no Search toggle).
export CHAT_WEB_SEARCH_PROVIDER=off
# End-to-end encrypted inference for the e2ee spec's accounts, against the stub (CHAT_E2E_TEST_UPSTREAM is refused
# outside development/test and for anything but loopback).
export CHUTES_API_ORIGIN="http://127.0.0.1:$STUB_PORT"
export CHAT_E2E_TEST_UPSTREAM="http://127.0.0.1:$STUB_PORT"
export CHAT_E2E_INFERENCE=cohort
export CHAT_E2E_INFERENCE_COHORT="$(printf 'test-chutes-e2ee-%s,' $(seq 1 24) $(seq 1 24 | sed 's/$/-r1/') | sed 's/,$//')"
export CHAT_JOBS_SECRET="${E2E_JOBS_SECRET:?E2E_JOBS_SECRET is not set (playwright.config.ts sets it)}"
export E2E_STUB_BEHAVIOUR="$RUN_DIR/stub-behaviour.json"

if [ -n "${E2E_BACKEND_ENV:-}" ]; then
  while IFS='=' read -r name value; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    export "$name=$value"
  done < "$E2E_BACKEND_ENV"
fi

cd "$RUN_DIR"
# Everything the backend logs goes to stdout (Playwright waits for the "Application startup complete" line) and to
# $RUN_DIR/backend.log.
exec > >(tee -a "$RUN_DIR/backend.log") 2>&1
echo '{}' > "$E2E_STUB_BEHAVIOUR"
"$PYTHON" -I "$BACKEND/tests/chat/e2e_stub/stub_chutes.py" --port "$STUB_PORT" --instances 2 --seed 7 \
  --extra-chute 2cc39ac2-4e9f-50de-849f-e99e45729396 --extra-chute c5cbd4df-7460-502b-a9f1-01071c670692 \
  --extra-chute 5c3d2e1f-0000-4000-8000-0000000000b1 \
  --behaviour "$E2E_STUB_BEHAVIOUR" --attest-module "$ROOT/chat/e2e/stub/attest_signer.py" --log "$RUN_DIR/stub-calls.jsonl" &
STUB_PID=$!
trap 'kill "$STUB_PID" 2>/dev/null || true' EXIT INT TERM
"$BACKEND/.venv/bin/uvicorn" --app-dir "$BACKEND" app.main:app --host 127.0.0.1 --port "$PORT" --no-access-log
