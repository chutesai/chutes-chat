#!/usr/bin/env bash
# Builds chat/ for the Playwright e2e suite (test mode and the __e2e* hooks, into chat/e2e/.dist so a real build's
# chat/dist is never one) and serves it with the chat Worker under `wrangler dev`, locally: the Worker's own nonce
# CSP, theme, cookie reduction and edge secret, in front of the e2e backend (e2e-backend.sh).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_PORT="${E2E_BACKEND_PORT:-8340}"
FRONTEND_PORT="${E2E_FRONTEND_PORT:-8341}"
INSPECTOR_PORT="${E2E_INSPECTOR_PORT:-8342}"
STATE_DIR="${E2E_WRANGLER_STATE:-/var/tmp/chutes-chat-e2e-$FRONTEND_PORT-wrangler}"

if [ -z "${E2E_EDGE_SECRET:-}" ]; then
  echo "e2e-frontend: E2E_EDGE_SECRET is not set (playwright.config.ts sets it)" >&2
  exit 1
fi

cd "$ROOT"
if [ "${E2E_SKIP_BUILD:-}" != "1" ]; then
  CHAT_E2E_BUILD=1 PUBLIC_CHAT_TEST_MODE=true CHAT_OUT_DIR=./chat/e2e/.dist node_modules/.bin/astro build --config astro.chat.config.mjs
  # The public documents the E2E verifier reads from api.chutes.ai, recorded (chutes-attest's test assets): the
  # Playwright build reads them from here (lib/e2e/attest-core.ts), so no request leaves the machine.
  mkdir -p chat/e2e/.dist/__e2e
  cp chat/src/lib/e2e/testdata/tdx-measurements.json chat/src/lib/e2e/testdata/image-digests.json chat/e2e/.dist/__e2e/
fi
rm -rf "$STATE_DIR"
exec node_modules/.bin/wrangler dev --config chat/e2e/wrangler.e2e.jsonc --env-file /dev/null --local \
  --ip 127.0.0.1 --port "$FRONTEND_PORT" --inspector-port "$INSPECTOR_PORT" --persist-to "$STATE_DIR" \
  --show-interactive-dev-session=false \
  --var "BACKEND_ORIGIN:http://127.0.0.1:$BACKEND_PORT" --var "EDGE_SHARED_SECRET:$E2E_EDGE_SECRET"
