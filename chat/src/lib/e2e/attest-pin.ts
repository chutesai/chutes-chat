/**
 * The verifier package the chat runs (chutes-attest's `web/` package), vendored as its npm tarball and pinned: the
 * tarball's sha256 (chat/vendor/chutes-attest-web.json, checked by attest-core.test.ts and by pnpm's lockfile
 * integrity), and the sha256 of its DCAP WebAssembly module, which the attestation worker requires before it loads
 * the module. Bump both with chat/scripts/vendor-attest-web.sh.
 */
export const ATTEST_WEB_PIN = {
  version: '0.1.0',
  source: 'chutesai/chutes-attest@v0.11.0',
  tarball: 'chutes-attest-web-0.1.0-v0.11.0.tgz',
  tarballSha256: '938ef0063b0f5f3fca1da3ed362b99d7423b8b36d0971a18a264f41dd1aebfa9',
  dcapWasmSha256: '89972a8f7b0ca6f37b74f3f4c8dc05473165c1b3deb1f6747c7492abf8ef1104',
} as const
