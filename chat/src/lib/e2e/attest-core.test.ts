/**
 * The attestation worker's core: bucket nonces (the backend's vectors), the relay mapping, the window and
 * availability rules, the vendored verifier's pins, and the Playwright build's test root. The verifier's own checks
 * (DCAP, NRAS, the measurement rows) are chutes-attest-web's, tested in chutes-attest against the Python profile.
 */
// @vitest-environment node
import { createHash, createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DCAP_WASM_SHA256 } from 'chutes-attest-web'
import { ATTEST_WEB_PIN } from './attest-pin'
import { bucketAccepted, bucketAcceptedUntil, bucketNonce, currentBucket } from './bucket'
import { b64encode, sha256Hex, utf8 } from './bytes'
import { createAttestor, relayUrl } from './attest-core'

const ORIGIN = 'https://chat.example'
const CHUTE = '7aa5e899-c0ba-5482-af48-d3f31d635c9f'
const require = createRequire(import.meta.url)
const DCAP = new Uint8Array(readFileSync(require.resolve('chutes-attest-web/dcap.wasm')))

// The Playwright build's test root (test-attest.ts); its private half lives in chat/e2e/stub/attest_signer.py too.
const TEST_ROOT_PKCS8 = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9kWveC6pey/plGyP
lJscY4yE9sXSjiee8dr2hUzTspShRANCAARa7bJGw/+9yrivMts8bEjyLM/EGjMJ
R9S5utdPXNkoUypzss2qAMyqTNgDTfCGzIkNPmUhX6snm85XmX6GVW4K
-----END PRIVATE KEY-----`

function signTest(payload: Record<string, unknown>): Record<string, unknown> {
  const text = JSON.stringify(payload)
  const signature = createSign('SHA256').update(text).sign({ key: TEST_ROOT_PKCS8, dsaEncoding: 'ieee-p1363' })
  return { payload: text, signature: signature.toString('base64') }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('bucket nonces', () => {
  it.each([
    [CHUTE, 5888208, '67f9d1c53a164351b1226628d76add4a222309fbfb9069d5fdc6aa699e4f622d'],
    [CHUTE, 0, 'a39e585c22e5990c0ba9ca06c20df9a4ad6b8347b99dcde38af4a3fcd23b2e10'],
    ['2cc39ac2-4e9f-50de-849f-e99e45729396', 5888209, '087bb78eddb91ac1606763768edaab3eda1560cee101a091a93fc25034fdc55e'],
  ])('nonce(%s, %i) is the backend’s', async (chute, bucket, nonce) => {
    expect(await bucketNonce(chute, bucket)).toBe(nonce)
  })

  it('accepts buckets at most two days old, and the next one', () => {
    const now = 5888208 * 300_000 + 10_000
    expect(currentBucket(now)).toBe(5888208)
    expect([0, 5887632, 5887633, 5888208, 5888209, 5888210, 5888208.5, NaN].map((b) => bucketAccepted(b, now))).toEqual([false, false, true, true, true, false, false, false])
    expect(bucketAcceptedUntil(5887633)).toBe((5888208 + 1) * 300_000)
  })
})

describe('the vendored verifier', () => {
  it('is the pinned tarball, with the pinned DCAP module', () => {
    const tarball = readFileSync(new URL(`../../../vendor/${ATTEST_WEB_PIN.tarball}`, import.meta.url))
    expect(createHash('sha256').update(tarball).digest('hex')).toBe(ATTEST_WEB_PIN.tarballSha256)
    const manifest = JSON.parse(readFileSync(new URL('../../../vendor/chutes-attest-web.json', import.meta.url), 'utf8'))
    expect(manifest).toMatchObject({ tarball: ATTEST_WEB_PIN.tarball, sha256: ATTEST_WEB_PIN.tarballSha256, dcap_wasm_sha256: ATTEST_WEB_PIN.dcapWasmSha256 })
    expect(DCAP_WASM_SHA256).toBe(ATTEST_WEB_PIN.dcapWasmSha256)
    expect(createHash('sha256').update(DCAP).digest('hex')).toBe(ATTEST_WEB_PIN.dcapWasmSha256)
  })
})

describe('relayUrl', () => {
  it('passes the relay routes and maps Intel’s root CRL address; refuses anything else', () => {
    expect(relayUrl(`${ORIGIN}/api/chat/e2e/pccs/tdx/certification/v4/tcb?fmspc=00`, ORIGIN)).toBe(`${ORIGIN}/api/chat/e2e/pccs/tdx/certification/v4/tcb?fmspc=00`)
    expect(relayUrl('https://certificates.trustedservices.intel.com/IntelSGXRootCA.der', ORIGIN)).toBe(`${ORIGIN}/api/chat/e2e/intel-certs/IntelSGXRootCA.der`)
    expect(() => relayUrl('https://api.trustedservices.intel.com/tdx/certification/v4/tcb', ORIGIN)).toThrow(/outside the relay/)
    expect(() => relayUrl('https://untrusted.example/api/chat/e2e/nras', ORIGIN)).toThrow()
  })
})

interface Served { bucket: number; entries: unknown[]; fetchedAt?: number }

/** `served` for every instance, or by instance id. */
function attestor(everyone: Served | { status: number } | Record<string, Served | { status: number }>, options: { measurements?: number[] } = {}) {
  const refused = [...(options.measurements ?? [])]
  const requests: string[] = []
  const slept: number[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    requests.push(url)
    if (url === 'https://api.chutes.ai/servers/tdx/measurements') {
      const status = refused.shift()
      return status ? new Response('', { status }) : new Response(MEASUREMENTS)
    }
    if (url === 'https://api.chutes.ai/chutes/image_digests') return new Response(IMAGE_DIGESTS)
    if (url.startsWith(`${ORIGIN}/api/chat/e2e/evidence/`)) {
      const asked = new URL(url).searchParams.getAll('instance_id')
      expect(asked).toHaveLength(1)
      const served = ('status' in everyone || 'bucket' in everyone ? everyone : everyone[asked[0]!]) as Served | { status: number }
      if ('status' in served) return new Response('{}', { status: served.status, headers: { 'Retry-After': '1' } })
      return new Response(JSON.stringify({ chute_id: CHUTE, bucket: served.bucket, nonce: 'ignored', fetched_at: Math.floor((served.fetchedAt ?? Date.now()) / 1000), evidence: { evidence: served.entries, failed_instance_ids: [], excluded_instance_ids: [] } }))
    }
    return new Response('', { status: 404 })
  })
  return { attestor: createAttestor({ fetch: fetch as unknown as typeof globalThis.fetch, dcapBytes: async () => DCAP, sleep: async (ms) => { slept.push(ms) } }), requests, slept }
}

// chutes-attest's recorded production documents (tests/assets/inference at bd88056d).
const MEASUREMENTS = readFileSync(new URL('./testdata/tdx-measurements.json', import.meta.url))
const IMAGE_DIGESTS = readFileSync(new URL('./testdata/image-digests.json', import.meta.url))
const KEY = b64encode(new Uint8Array(1184).fill(7))
const instance = { instanceId: 'inst-1', e2ePubkey: KEY, configId: 'cfg', version: 'v' }

describe('createAttestor', () => {
  it.each([5, -577])('evidence outside the accepted window gives no verdict (%i buckets from now)', async (offset) => {
    const { attestor: a } = attestor({ bucket: currentBucket() + offset, entries: [] })
    const [verdict] = await a.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, 'csrf')
    expect(verdict).toMatchObject({ verified: false, code: 'unavailable' })
    expect(verdict!.reason).toMatch(/outside the accepted window/)
  })

  it('judges each instance by its own evidence, at most two days old, for 15 minutes from the check', async () => {
    vi.stubEnv('PUBLIC_CHAT_E2E_TEST_ATTEST', '1')
    const at = Date.now()
    const serve = async (instanceId: string, days: number, key = KEY): Promise<Served> => {
      const bucket = currentBucket(at - days * 86_400_000)
      const nonce = await bucketNonce(CHUTE, bucket)
      const payload = { chute_id: CHUTE, instance_id: instanceId, nonce, report_data: await sha256Hex(utf8(nonce + key)), level: 'vm' }
      return { bucket, fetchedAt: bucket * 300_000, entries: [{ instance_id: instanceId, test_attestation: signTest(payload) }] }
    }
    const { attestor: a, requests, slept } = attestor({
      'inst-new': await serve('inst-new', 0),
      'inst-old': await serve('inst-old', 1.9),
      'inst-too-old': await serve('inst-too-old', 2),
      'inst-other-key': await serve('inst-other-key', 1.9, b64encode(new Uint8Array(1184).fill(9))),
      'inst-missing': { status: 503 },
    })
    const ids = ['inst-new', 'inst-old', 'inst-too-old', 'inst-other-key', 'inst-missing']
    const verdicts = await a.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: ids.map((instanceId) => ({ ...instance, instanceId })) }, null)
    expect(verdicts.map((verdict) => verdict.code)).toEqual(['ok', 'ok', 'unavailable', 'key_binding', 'unavailable'])
    expect(verdicts[1]!.bucket).toBe(currentBucket(at - 1.9 * 86_400_000))
    for (const verdict of verdicts.slice(0, 2)) {
      expect(verdict.validUntil! - at).toBeGreaterThanOrEqual(900_000)
      expect(verdict.validUntil! - Date.now()).toBeLessThanOrEqual(900_000)
    }
    // The one that isn't in yet is not waited for.
    expect(requests.filter((url) => url.includes('/e2e/evidence/'))).toHaveLength(5)
    expect(slept).toEqual([])
  })

  it('a missing measurement list or evidence cache gives no verdict, after retrying a 503', async () => {
    const missingList = attestor({ bucket: currentBucket(), entries: [] }, { measurements: [502, 429, 502] })
    expect((await missingList.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ code: 'unavailable', reason: expect.stringContaining('measurements answered 502') })
    expect(missingList.requests.filter((url) => url.endsWith('/measurements'))).toHaveLength(3)
    expect(missingList.slept).toEqual([1000, 3000])
    const pending = attestor({ status: 503 })
    expect((await pending.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ code: 'unavailable' })
    expect(pending.requests.filter((url) => url.includes('/e2e/evidence/'))).toHaveLength(3)
  })

  it('an unsigned (stub) quote never verifies with the real verifier', async () => {
    const entry = { instance_id: 'inst-1', tee_type: 'tdx', quote: b64encode(new Uint8Array(1020)), gpu_evidence: [], workload: null, gpu_evidence_raw: '[]', nvswitch_evidence_raw: null, certificate: b64encode(utf8('stub')), signature: null, attested_body: null }
    const { attestor: a } = attestor({ bucket: currentBucket(), entries: [entry] })
    const [verdict] = await a.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null)
    expect(verdict!.verified).toBe(false)
    expect(verdict!.code).not.toBe('ok')
  })

  it('a measurement list that comes at the third read is used', async () => {
    vi.stubEnv('PUBLIC_CHAT_E2E_TEST_ATTEST', '1')
    const bucket = currentBucket()
    const nonce = await bucketNonce(CHUTE, bucket)
    const payload = { chute_id: CHUTE, instance_id: 'inst-1', nonce, report_data: await sha256Hex(utf8(nonce + KEY)), level: 'vm' }
    const { attestor: a, requests, slept } = attestor({ bucket, entries: [{ instance_id: 'inst-1', test_attestation: signTest(payload) }] }, { measurements: [502, 502] })
    for (let turn = 0; turn < 2; turn += 1) {
      expect((await a.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ code: 'ok' })
    }
    expect(requests.filter((url) => url.endsWith('/measurements'))).toHaveLength(3)
    expect(slept).toEqual([1000, 3000])
  })

  it('the test root (Playwright builds only) binds the listed key to the browser’s nonce', async () => {
    vi.stubEnv('PUBLIC_CHAT_E2E_TEST_ATTEST', '1')
    const bucket = currentBucket()
    const nonce = await bucketNonce(CHUTE, bucket)
    const entryFor = async (key: string, payloadNonce = nonce) => ({
      instance_id: 'inst-1',
      test_attestation: signTest({ chute_id: CHUTE, instance_id: 'inst-1', nonce: payloadNonce, report_data: await sha256Hex(utf8(payloadNonce + key)), level: 'vm' }),
    })
    const good = attestor({ bucket, entries: [await entryFor(KEY)] })
    const [ok] = await good.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null)
    expect(ok).toMatchObject({ verified: true, level: 'vm', code: 'ok', verifier: 'chutes-chat-e2e-test-root' })
    expect(ok!.validUntil).toBeGreaterThan(Date.now())
    expect(ok!.evidenceSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(await good.attestor.bundle(CHUTE, 'inst-1')).toMatchObject({ format: 'chutes-chat.e2e-evidence.v1', nonce, e2e_pubkey: KEY })

    // Evidence that binds a key other than the listed one: refused.
    const swapped = attestor({ bucket, entries: [await entryFor(b64encode(new Uint8Array(1184).fill(9)))] })
    expect((await swapped.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ verified: false, code: 'key_binding' })

    // Evidence under the cache's own (other) nonce: refused.
    const stale = attestor({ bucket, entries: [await entryFor(KEY, 'f'.repeat(64))] })
    expect((await stale.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ verified: false })

    // A tampered signature: refused.
    const forged = await entryFor(KEY)
    ;(forged.test_attestation as { payload: string }).payload = (forged.test_attestation as { payload: string }).payload.replace('"vm"', '"strong"')
    const tampered = attestor({ bucket, entries: [forged] })
    expect((await tampered.attestor.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]).toMatchObject({ verified: false, code: 'quote_invalid' })
  })

  it('never uses the test root in a build without the flag', async () => {
    const bucket = currentBucket()
    const nonce = await bucketNonce(CHUTE, bucket)
    const entry = { instance_id: 'inst-1', test_attestation: signTest({ chute_id: CHUTE, instance_id: 'inst-1', nonce, report_data: await sha256Hex(utf8(nonce + KEY)), level: 'vm' }) }
    const { attestor: a } = attestor({ bucket, entries: [entry] })
    expect((await a.verifyInstances({ chuteId: CHUTE, origin: ORIGIN, instances: [instance] }, null))[0]!.verified).toBe(false)
  })
})
