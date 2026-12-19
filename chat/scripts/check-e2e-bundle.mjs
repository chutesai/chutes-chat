// Checks a real chat build (chat/dist) for end-to-end encrypted inference:
//   - the test root of the Playwright build (chat/src/lib/e2e/test-attest.ts) is not in it;
//   - the ML-KEM module and the DCAP module it ships are the pinned bytes;
//   - the verifier's pinned trust root (Intel's SGX root CA, by sha256) and NVIDIA's NRAS policy pin are in it.
//
//   node chat/scripts/check-e2e-bundle.mjs [chat/dist]
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const dist = process.argv[2] ?? join(root, 'chat/dist');
const read = (path) => readFileSync(join(root, path), 'utf8');
const pinOf = (text, name) => {
  const match = new RegExp(`${name}\\s*=\\s*['"]([0-9a-f]{64})['"]`).exec(text);
  if (!match) throw new Error(`no ${name} pin`);
  return match[1];
};
const MLKEM = pinOf(read('chat/src/lib/e2e/mlkem-pin.ts'), 'MLKEM_WASM_SHA256');
const DCAP = /dcapWasmSha256:\s*'([0-9a-f]{64})'/.exec(read('chat/src/lib/e2e/attest-pin.ts'))[1];
const INTEL_ROOT = pinOf(read('node_modules/chutes-attest-web/dist/tdx/verify.js'), 'INTEL_SGX_ROOT_CA_SHA256');
const NRAS_POLICY = pinOf(read('node_modules/chutes-attest-web/dist/nras/nras.js'), 'POLICY_SHA256');
const TEST_ROOT_MARKERS = ['chutes-chat-e2e-test-root', 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEWu2yRsP', 'stub/model-TEE', '/__e2e/'];

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else yield path;
  }
}

const problems = [];
const wasm = new Set();
let text = '';
for (const path of files(dist)) {
  const bytes = readFileSync(path);
  if (path.endsWith('.wasm')) wasm.add(createHash('sha256').update(bytes).digest('hex'));
  if (/\.(m?js|html)$/.test(path)) {
    const content = bytes.toString('utf8');
    for (const marker of TEST_ROOT_MARKERS) if (content.includes(marker)) problems.push(`${path} contains the test root (${marker})`);
    text += content;
  }
}
if (!wasm.has(MLKEM)) problems.push(`no mlkem.wasm with the pinned sha256 ${MLKEM}`);
if (!wasm.has(DCAP)) problems.push(`no dcap.wasm with the pinned sha256 ${DCAP}`);
if (!text.includes(INTEL_ROOT)) problems.push(`the Intel SGX root CA pin ${INTEL_ROOT} is not in the bundle`);
if (!text.includes(NRAS_POLICY)) problems.push(`the NRAS policy pin ${NRAS_POLICY} is not in the bundle`);
if (problems.length) {
  for (const problem of problems) console.error(`check-e2e-bundle: ${problem}`);
  process.exit(1);
}
console.log(`check-e2e-bundle: ${dist} ships the pinned ML-KEM and DCAP modules and roots, and no test root`);
