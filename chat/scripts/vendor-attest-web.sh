#!/usr/bin/env bash
# Vendors a chutes-attest `web/` tarball (chutes-attest-web) for the chat's attestation worker and pins it:
#
#   chat/scripts/vendor-attest-web.sh <tarball path or https URL> <sha256> <source label>
#
# For a release, take the tarball and its sha256 from the release's SHA256SUMS, for example:
#   chat/scripts/vendor-attest-web.sh \
#     https://github.com/chutesai/chutes-attest/releases/download/v0.11.0/chutes-attest-web-<version>.tgz \
#     <sha256 from SHA256SUMS> chutesai/chutes-attest@v0.11.0
#
# It refuses a tarball whose sha256 is not the one given, copies it to chat/vendor/, points package.json and the
# lockfile at it (pnpm records its integrity), and rewrites the two pins: chat/vendor/chutes-attest-web.json and
# chat/src/lib/e2e/attest-pin.ts (the tarball's sha256 and its DCAP module's sha256, which the worker requires). Then
# run the chat unit suite (attest-core.test.ts checks the pins) and `pnpm build:chat` (the bundle check).
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: $0 <tarball path or https URL> <sha256> <source label>" >&2
  exit 2
fi
SOURCE="$1"
WANT="$2"
LABEL="$3"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

case "$SOURCE" in
  https://*) curl -fsSL --proto '=https' -o "$WORK/web.tgz" "$SOURCE" ;;
  *) cp "$SOURCE" "$WORK/web.tgz" ;;
esac
GOT="$(sha256sum "$WORK/web.tgz" | cut -d' ' -f1)"
if [ "$GOT" != "$WANT" ]; then
  echo "vendor-attest-web: the tarball is $GOT, not $WANT" >&2
  exit 1
fi

mkdir -p "$WORK/x"
tar -xzf "$WORK/web.tgz" -C "$WORK/x" package/package.json package/dist/dcap.wasm
VERSION="$(node -e 'process.stdout.write(require(process.argv[1]).version)' "$WORK/x/package/package.json")"
DCAP="$(sha256sum "$WORK/x/package/dist/dcap.wasm" | cut -d' ' -f1)"
TAG="$(printf '%s' "$LABEL" | sed 's/.*@//' | tr -c 'A-Za-z0-9.\n-' '-' | cut -c1-16)"
NAME="chutes-attest-web-$VERSION-$TAG.tgz"

cd "$ROOT"
OLD="$(node -e 'process.stdout.write(require("./chat/vendor/chutes-attest-web.json").tarball)')"
cp "$WORK/web.tgz" "chat/vendor/$NAME"
[ "$OLD" != "$NAME" ] && rm -f "chat/vendor/$OLD"

node - "$NAME" "$GOT" "$DCAP" "$VERSION" "$LABEL" <<'EOF'
const fs = require('node:fs')
const [name, sha, dcap, version, label] = process.argv.slice(2)
const manifest = JSON.parse(fs.readFileSync('chat/vendor/chutes-attest-web.json', 'utf8'))
Object.assign(manifest, { version, source: label, tarball: name, sha256: sha, dcap_wasm_sha256: dcap })
fs.writeFileSync('chat/vendor/chutes-attest-web.json', JSON.stringify(manifest, null, 2) + '\n')
const pinPath = 'chat/src/lib/e2e/attest-pin.ts'
let pin = fs.readFileSync(pinPath, 'utf8')
pin = pin
  .replace(/version: '[^']*'/, `version: '${version}'`)
  .replace(/source: '[^']*'/, `source: '${label}'`)
  .replace(/tarball: '[^']*'/, `tarball: '${name}'`)
  .replace(/tarballSha256: '[0-9a-f]{64}'/, `tarballSha256: '${sha}'`)
  .replace(/dcapWasmSha256: '[0-9a-f]{64}'/, `dcapWasmSha256: '${dcap}'`)
fs.writeFileSync(pinPath, pin)
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
pkg.dependencies['chutes-attest-web'] = `file:chat/vendor/${name}`
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n')
EOF

pnpm install --lockfile-only >/dev/null
pnpm install --frozen-lockfile >/dev/null
echo "vendored $NAME ($GOT); dcap.wasm $DCAP; source $LABEL"
