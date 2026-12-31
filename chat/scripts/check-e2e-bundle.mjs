// Checks a real chat build (chat/dist) for end-to-end encrypted inference:
//   - the test root of the Playwright build (chat/src/lib/e2e/test-attest.ts) is not in it;
//   - the ML-KEM module and the DCAP module it ships are the pinned bytes;
//   - the verifier's pinned trust root (Intel's SGX root CA, by sha256) and its two NRAS policy pins are in it;
//   - the web search's pins (chat/src/lib/websearch/pins.json: measurement keys and endpoint ids) are in it, and the
//     test keys of chutes-tdx-measure's vectors (used by the search tests only) are not.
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
// One policy for each claims version NVIDIA is asked for: 3.0 and 4.0.
const NRAS_POLICIES = ['POLICY_SHA256', 'POLICY_4_SHA256'].map((name) => pinOf(read('node_modules/chutes-attest-web/dist/nras/nras.js'), name));
const TEST_ROOT_MARKERS = ['chutes-chat-e2e-test-root', 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEWu2yRsP', 'stub/model-TEE', '/__e2e/'];
// The web search's pinned measurement keys (chat/src/lib/websearch/pins.json), and the test keys of chutes-tdx-measure's
// vectors (their private seeds are public), which chat/src/lib/websearch/vm-attest.test.ts injects.
const SEARCH_PINS = JSON.parse(read('chat/src/lib/websearch/pins.json'));
if (!Array.isArray(SEARCH_PINS.measurement_keys) || !SEARCH_PINS.measurement_keys.every((key) => /^[A-Za-z0-9+/]{43}=$/.test(key))) {
  throw new Error('chat/src/lib/websearch/pins.json: measurement_keys must list base64 keys of 32 bytes');
}
const SEARCH_KEYS = SEARCH_PINS.measurement_keys;
if (!Array.isArray(SEARCH_PINS.endpoint_ids) || !SEARCH_PINS.endpoint_ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) {
  throw new Error('chat/src/lib/websearch/pins.json: endpoint_ids must list canonical lower-case UUIDs');
}
const SEARCH_ENDPOINTS = SEARCH_PINS.endpoint_ids;
const TEST_MEASUREMENT_KEYS = Object.values(JSON.parse(read('chat/src/lib/websearch/testdata/measurements.json')).keys).map((key) => key.public_key_b64);
if (TEST_MEASUREMENT_KEYS.length === 0) throw new Error('no test keys in chat/src/lib/websearch/testdata/measurements.json');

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
    for (const key of TEST_MEASUREMENT_KEYS) if (content.includes(key)) problems.push(`${path} contains a test measurement key (${key})`);
    text += content;
  }
}
if (!wasm.has(MLKEM)) problems.push(`no mlkem.wasm with the pinned sha256 ${MLKEM}`);
if (!wasm.has(DCAP)) problems.push(`no dcap.wasm with the pinned sha256 ${DCAP}`);
if (!text.includes(INTEL_ROOT)) problems.push(`the Intel SGX root CA pin ${INTEL_ROOT} is not in the bundle`);
for (const policy of NRAS_POLICIES) if (!text.includes(policy)) problems.push(`the NRAS policy pin ${policy} is not in the bundle`);
for (const key of SEARCH_KEYS) {
  if (TEST_MEASUREMENT_KEYS.includes(key)) problems.push(`the web search pins a test measurement key (${key})`);
  if (!text.includes(key)) problems.push(`the web search measurement key ${key} is not in the bundle`);
}
for (const id of SEARCH_ENDPOINTS) if (!text.includes(id)) problems.push(`the web search endpoint id ${id} is not in the bundle`);
if (problems.length) {
  for (const problem of problems) console.error(`check-e2e-bundle: ${problem}`);
  process.exit(1);
}
console.log(`check-e2e-bundle: ${dist} ships the pinned ML-KEM and DCAP modules and roots, ${SEARCH_KEYS.length} web search measurement key(s) and ${SEARCH_ENDPOINTS.length} endpoint id(s), and no test root or test key`);
