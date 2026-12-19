/**
 * The verifier package the chat runs (chutes-attest's `web/` package), vendored as its npm tarball and pinned: the
 * tarball's sha256 (chat/vendor/chutes-attest-web.json, checked by attest-core.test.ts and by pnpm's lockfile
 * integrity), and the sha256 of its DCAP WebAssembly module, which the attestation worker requires before it loads
 * the module. Bump both with chat/scripts/vendor-attest-web.sh.
 */
export const ATTEST_WEB_PIN = {
  version: '0.2.0',
  source: 'chutesai/chutes-attest@v0.12.0',
  tarball: 'chutes-attest-web-0.2.0-v0.12.0.tgz',
  tarballSha256: '9bbe99731b50020c62e6571cf3989a114b9ecfdd1945f9f8edda800126ab1578',
  dcapWasmSha256: '89972a8f7b0ca6f37b74f3f4c8dc05473165c1b3deb1f6747c7492abf8ef1104',
} as const
