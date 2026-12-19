/**
 * Test only: the Playwright harness's test root (chutes-chat-e2e-test-root). The stub API (the site API's Chutes stub
 * with chat/e2e/stub/attest_signer.py) cannot produce Intel- and NVIDIA-signed evidence, so its instances carry a
 * `test_attestation` record signed with this file's ECDSA P-256 test key over the same facts the real verifier binds
 * (the signature is ECDSA P-256 over the payload's UTF-8, raw r ‖ s, base64): the chute, the instance, the browser's
 * bucket nonce and REPORTDATA[0:32] = sha256(nonce + listed key). Evidence that binds a key other than the listed one
 * fails here as it does in the real profile (I4).
 *
 * Imported only when PUBLIC_CHAT_E2E_TEST_ATTEST is '1', which astro.chat.config.mjs sets for the Playwright build
 * alone; every other build compiles the import out, and chat/scripts/check-e2e-bundle.mjs fails a build that
 * contains this root.
 */

import { b64decode, sha256Hex, utf8 } from './bytes'
import type { InstanceVerdict, ListedInstance, VerdictLevel } from './attest-types'

export const TEST_ROOT_NAME = 'chutes-chat-e2e-test-root'
const TEST_ROOT_SPKI =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEWu2yRsP/vcq4rzLbPGxI8izPxBozCUfUubrXT1zZKFMqc7LNqgDMqkzYA03whsyJDT5lIV+rJ5vOV5l+hlVuCg=='

let rootKey: Promise<CryptoKey> | null = null

function key(): Promise<CryptoKey> {
  rootKey ??= crypto.subtle.importKey('spki', b64decode(TEST_ROOT_SPKI) as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  return rootKey
}

export async function verifyTestInstance(input: {
  chuteId: string
  instance: ListedInstance
  entry: Record<string, unknown>
  nonce: string
  bucket: number
  fetchedAt: number
  now: number
}): Promise<InstanceVerdict> {
  const record = input.entry.test_attestation as Record<string, unknown>
  const base: InstanceVerdict = {
    chuteId: input.chuteId,
    instanceId: input.instance.instanceId,
    e2ePubkey: input.instance.e2ePubkey,
    configId: input.instance.configId,
    version: input.instance.version,
    verified: false,
    level: null,
    code: 'quote_invalid',
    reason: '',
    validUntil: null,
    verifiedAt: input.now,
    bucket: input.bucket,
    evidenceFetchedAt: input.fetchedAt,
    evidenceSha256: null,
    measurement: { name: 'e2e test VM', version: String(record.measurement_version ?? '1.5.0') },
    layout: 'unbound',
    tcbStatus: 'UpToDate',
    gpuMode: 'nvle',
    gpuScope: 'test root: no GPU evidence',
    sharedVm: 'shared VM: 1 of 8 GPUs attested',
    gpus: { attested: 1, total: 8 },
    workload: null,
    imageDigestPinned: false,
    checks: null,
    measurementListSha256: null,
    imageDigestsSha256: null,
    verifier: TEST_ROOT_NAME,
  }
  const payloadText = typeof record.payload === 'string' ? record.payload : ''
  const signature = typeof record.signature === 'string' ? record.signature : ''
  let valid = false
  try {
    valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await key(), b64decode(signature) as BufferSource, utf8(payloadText) as BufferSource)
  } catch {
    valid = false
  }
  if (!valid) return { ...base, reason: 'I3: the test quote is not signed by the test root' }
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(payloadText) as Record<string, unknown>
  } catch {
    return { ...base, reason: 'I3: the test quote is not JSON' }
  }
  if (payload.chute_id !== input.chuteId || payload.instance_id !== input.instance.instanceId) {
    return { ...base, code: 'not_listed', reason: 'I1: the test quote names another instance' }
  }
  if (payload.nonce !== input.nonce) return { ...base, code: 'key_binding', reason: "I2: the test quote answers another nonce" }
  const binding = await sha256Hex(utf8(input.nonce + input.instance.e2ePubkey))
  if (payload.report_data !== binding) {
    return { ...base, code: 'key_binding', reason: 'I4: REPORTDATA does not bind the listed key to the nonce' }
  }
  const level: VerdictLevel = payload.level === 'strong' ? 'strong' : 'vm'
  return {
    ...base,
    verified: true,
    level,
    layout: level === 'strong' ? 'bound' : 'unbound',
    code: 'ok',
    reason: 'test root',
    validUntil: Math.min(input.now + 900_000, (input.bucket + 3) * 300_000),
  }
}
