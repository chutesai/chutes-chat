/**
 * The verifier package the chat runs (chutes-attest's `web/` package), vendored as its npm tarball and pinned: the
 * tarball's sha256 (chat/vendor/chutes-attest-web.json, checked by attest-core.test.ts and by pnpm's lockfile
 * integrity), and the sha256 of its DCAP WebAssembly module, which the attestation worker requires before it loads
 * the module. Bump both with chat/scripts/vendor-attest-web.sh.
 */
export const ATTEST_WEB_PIN = {
  version: '0.3.0',
  source: 'chutesai/chutes-attest@v0.13.0',
  tarball: 'chutes-attest-web-0.3.0-v0.13.0.tgz',
  tarballSha256: '545a0ea92e401e0008a2187a0ce491dc2ccf4bfaf48458a3c854a90f5c25163d',
  dcapWasmSha256: '89972a8f7b0ca6f37b74f3f4c8dc05473165c1b3deb1f6747c7492abf8ef1104',
} as const
