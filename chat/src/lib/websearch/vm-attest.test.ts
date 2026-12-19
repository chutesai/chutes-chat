/**
 * The search VM check in the attestation worker (vm-attest.ts) through the vendored chutes-attest-web
 * (`verifyVmEndpointInstance`), with chutes-tdx-measure's test vectors (testdata/measurements.json and
 * quote.json, pinned in testdata/SOURCES): its test measurement keys, its signed document and its synthetic quote,
 * which binds a known nonce and the vectors' VM key and carries the document's registers but no Intel signature.
 * The test keys are injected here only: the bundle pins none (pin.ts), and check-e2e-bundle.mjs fails a build that
 * carries them. Intel DCAP itself is chutes-attest's to test (a genuine quote can't bind these vectors' nonce), so
 * the best verdict here is "every row but Intel's": `unavailable` with only the quote row open.
 */
// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { createVerifierCache, dcapLoaded, loadDcap } from 'chutes-attest-web'
import { relayUrl, createAttestor } from '../e2e/attest-core'
import { b64decode, b64encode, fromHex } from '../e2e/bytes'
import { SEARCH_PINS } from './pin'
import { createVmAttestor } from './vm-attest'

const ORIGIN = 'https://chat.example'
const read = (name: string) => readFileSync(new URL(`./testdata/${name}`, import.meta.url))
const MEASUREMENTS = JSON.parse(read('measurements.json').toString('utf8'))
const QUOTES = JSON.parse(read('quote.json').toString('utf8'))
const GATE = JSON.parse(read('e2e_v2.json').toString('utf8'))
const require = createRequire(import.meta.url)
const DCAP = new Uint8Array(readFileSync(require.resolve('chutes-attest-web/dcap.wasm')))

const KEY1 = MEASUREMENTS.keys['measurement-key-1'].public_key_b64 as string
const KEY2 = MEASUREMENTS.keys['measurement-key-2'].public_key_b64 as string
const DOC0 = MEASUREMENTS.document_cases[0]
const NONCE = fromHex(QUOTES.nonce_hex)
const PLAIN = b64decode(QUOTES.quotes.find((q: { name: string }) => q.name === 'plain').quote_b64)
// The quote binds the gate vectors' "vm-1" key (quote.json: "vm-1 (reportdata.json)", the same key as e2e_v2.json's).
const VM1 = GATE.vm_key.public_key_b64 as string
const OTHER_KEY = GATE.response_key.public_key_b64 as string
const INSTANCE = QUOTES.instance as { project_number: string; zone: string; instance_id: string }
const ENDPOINT_ID = '7d0c5e4a-2b1f-4c3d-9e8f-0a1b2c3d4e5f'
const TEST_PINS = { measurementKeys: [KEY1], endpointIds: [ENDPOINT_ID], machineTypes: ['c3-standard-4'] }

function listing(overrides: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    endpoint_id: ENDPOINT_ID,
    kind: 'tdx_vm',
    owner_id: '0b9a8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d',
    mode: 'isolated',
    routes: [{ path: '/v1/search', stream: false }],
    callers: ['1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5'],
    vm: { image_sha256: MEASUREMENTS.image_sha256, measurement_key_sha256: MEASUREMENTS.keys['measurement-key-1'].fingerprint_sha256, machine_type: 'c3-standard-4', region: 'us-central1' },
    measurements: [{ document_b64: DOC0.document_b64, signature_b64: DOC0.signature_b64, document_sha256: DOC0.document_sha256 }],
    instances: [{ instance_id: INSTANCE.instance_id, gce: { ...INSTANCE }, e2e_pubkey: VM1, nonces: ['n0nce-AAAA_1'] }],
    nonce_expires_in: 300,
    ...overrides,
  }))
}

const attestBody = (quote: Uint8Array, key = VM1) => new TextEncoder().encode(JSON.stringify({ quote: b64encode(quote), public_key: key }))

function setup(options: { pins?: typeof TEST_PINS; attest?: Uint8Array | null; evidenceStatus?: number; evidenceCode?: string; random?: Uint8Array; hang?: boolean } = {}) {
  const requests: string[] = []
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    requests.push(input)
    if (input.startsWith(`${ORIGIN}/api/chat/search/evidence?`)) {
      if (options.hang) {
        await new Promise<void>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
      }
      if (options.evidenceStatus) return new Response(JSON.stringify({ detail: { code: options.evidenceCode ?? 'vm_attest_unavailable' } }), { status: options.evidenceStatus })
      return new Response((options.attest ?? attestBody(PLAIN)) as BodyInit, { status: 200 })
    }
    // Intel's collateral through the relay: not served here, so the quote row stays open.
    return new Response('', { status: 404 })
  })
  const attestor = createVmAttestor({
    fetch: fetch as unknown as (input: string, init?: RequestInit) => Promise<Response>,
    now: () => Date.now(),
    ensureDcap: async () => {
      if (!dcapLoaded()) await loadDcap(DCAP as Uint8Array<ArrayBuffer>)
    },
    cache: createVerifierCache(),
    relayUrl,
    pins: options.pins ?? TEST_PINS,
    verifierName: 'test',
    randomBytes: () => (options.random ?? NONCE).slice(),
    evidenceTimeoutMs: options.hang ? 50 : undefined,
  })
  const verify = (listingBytes = listing(), instanceId = INSTANCE.instance_id, endpointId = ENDPOINT_ID) => attestor.verifySearchInstance({ listing: listingBytes, endpointId, instanceId, origin: ORIGIN })
  return { verify, requests, attestor }
}

describe('the vectors', () => {
  it('are the pinned copies of chutes-tdx-measure b8fc8a6', () => {
    const sources = read('SOURCES').toString('utf8')
    for (const name of ['measurements.json', 'quote.json']) {
      const digest = createHash('sha256').update(read(name)).digest('hex')
      expect(sources, name).toContain(`${digest}  ${name}  chutesai/chutes-tdx-measure@b8fc8a666d13a7bec28ea55932a0d0f5f3678373`)
    }
  })

  it('the bundle pins the search endpoint, its measurement key and a c3-standard-4 machine type, and no test key', () => {
    expect(SEARCH_PINS.measurementKeys).not.toContain(KEY1)
    expect(SEARCH_PINS.measurementKeys).not.toContain(KEY2)
    expect(SEARCH_PINS.endpointIds).not.toContain(ENDPOINT_ID)
    expect(SEARCH_PINS.measurementKeys).toHaveLength(1)
    // The key's fingerprint (SHA-256 of its 32 raw bytes), as the operator published it.
    expect(createHash('sha256').update(b64decode(SEARCH_PINS.measurementKeys[0]!)).digest('hex')).toBe('e7df63e4f8cf162bd4f90063701a7adee733021536c5028ca6d00bdf40348343')
    expect(SEARCH_PINS.endpointIds).toEqual(['f3d28571-e2df-4862-b45a-d2112267c8c6'])
    expect(SEARCH_PINS.machineTypes).toEqual(['c3-standard-4'])
  })
})

describe('verifying a search VM', () => {
  it('asks the evidence for its own 32 random bytes, and every row but Intel’s passes under the test key', async () => {
    const { verify, requests } = setup()
    const verdict = await verify()
    const evidence = new URL(requests[0]!)
    expect(evidence.pathname).toBe('/api/chat/search/evidence')
    expect([...evidence.searchParams.keys()]).toEqual(['instance_id', 'nonce'])
    expect(evidence.searchParams.get('instance_id')).toBe(INSTANCE.instance_id)
    expect(evidence.searchParams.get('nonce')).toBe(QUOTES.nonce_hex)
    // The synthetic quote carries no PCK certificate chain, so not even Intel's collateral is asked for (the relay
    // mapping of those requests is attest-core.test.ts's): the evidence is the only request.
    expect(requests).toHaveLength(1)
    expect(verdict).toMatchObject({ verified: false, code: 'unavailable', e2ePubkey: null, validUntil: null })
    // The only open row is the quote's (no collateral, no Intel signature): binding, machine type and measurements passed,
    // the last on the signed document's first exact c3-standard-4 entry.
    expect(verdict.reason).toMatch(/^quote: Intel's collateral for the quote could not be fetched/)
    expect(verdict.reason).not.toMatch(/binding|vm:|measurements/)
    expect(verdict.matched).toEqual({ documentSha256: DOC0.document_sha256, entryIndex: 0, machineType: 'c3-standard-4', imageSha256: MEASUREMENTS.image_sha256 })
  })

  it('names the key that signed the matched document and the quote’s registers, and keeps the evidence for download', async () => {
    const { verify, attestor } = setup({ pins: { measurementKeys: [KEY2, KEY1], endpointIds: [ENDPOINT_ID], machineTypes: ['c3-standard-4'] } })
    const verdict = await verify()
    expect(verdict).toMatchObject({
      endpointId: ENDPOINT_ID,
      measurementKeySha256: MEASUREMENTS.keys['measurement-key-1'].fingerprint_sha256,
      mrtd: QUOTES.registers_hex.mrtd,
      rtmr0: QUOTES.registers_hex.rtmr0,
    })
    const bundle = attestor.bundle(INSTANCE.instance_id)!
    expect(bundle).toMatchObject({ format: 'chutes-chat.search-vm-evidence.v1', endpoint_id: ENDPOINT_ID, instance_id: INSTANCE.instance_id, nonce: QUOTES.nonce_hex, verdict })
    expect(new TextDecoder().decode(b64decode(bundle.listing_b64))).toBe(new TextDecoder().decode(listing()))
    expect(new TextDecoder().decode(b64decode(bundle.attest_b64))).toBe(new TextDecoder().decode(attestBody(PLAIN)))
    expect(bundle.pins.measurement_keys).toEqual([KEY2, KEY1])
    expect(attestor.bundle('5813945712345678902')).toBeNull()
  })

  it('refuses evidence for another nonce (the quote binds the bytes the browser chose)', async () => {
    const { verify } = setup({ random: new Uint8Array(32).fill(7) })
    expect(await verify()).toMatchObject({ verified: false, code: 'binding' })
  })

  it('refuses documents signed by a key that is not pinned', async () => {
    const { verify } = setup({ pins: { measurementKeys: [KEY2], endpointIds: [ENDPOINT_ID], machineTypes: ['c3-standard-4'] } })
    expect(await verify()).toMatchObject({ verified: false, code: 'measurements_unsigned' })
  })

  it('refuses a machine type that is not pinned', async () => {
    const { verify } = setup({ pins: { measurementKeys: [KEY1], endpointIds: [ENDPOINT_ID], machineTypes: ['c3-standard-8'] } })
    expect(await verify()).toMatchObject({ verified: false, code: 'machine_type' })
  })

  it('refuses evidence for another key than the listed one, and registers that no signed entry has', async () => {
    expect(await setup({ attest: attestBody(PLAIN, OTHER_KEY) }).verify()).toMatchObject({ verified: false, code: 'not_listed' })
    const changed = PLAIN.slice()
    changed[48 + 376] = changed[48 + 376]! ^ 1 // RTMR1
    expect(await setup({ attest: attestBody(changed) }).verify()).toMatchObject({ verified: false, code: 'measurements_unmatched' })
  })

  it('refuses a malformed listing or evidence, an instance not listed, and gives no verdict without evidence', async () => {
    expect((await setup().verify(listing({ kind: 'container' }))).code).toBe('listing_invalid')
    expect((await setup().verify(listing(), '5813945712345678902')).code).toBe('not_listed')
    expect((await setup().verify(listing(), 'inst-1')).code).toBe('not_listed')
    expect((await setup({ attest: new TextEncoder().encode('{"quote": "", "public_key": ""}') }).verify()).code).toBe('attest_invalid')
    const none = await setup({ evidenceStatus: 503 }).verify()
    expect(none).toMatchObject({ verified: false, code: 'unavailable' })
    expect(none.reason).toMatch(/answered 503/)
  })

  it('verifies only the pinned endpoint’s listing: another endpoint is refused, by the worker or by the verifier', async () => {
    const other = '2f0b6c1e-0000-4000-8000-000000000abc'
    const notPinned = setup()
    expect(await notPinned.verify(listing({ endpoint_id: other }), INSTANCE.instance_id, other)).toMatchObject({ verified: false, code: 'listing_invalid' })
    expect(notPinned.requests).toHaveLength(0)
    // Asked for the pinned endpoint, but the listing names another one.
    expect(await setup().verify(listing({ endpoint_id: other }))).toMatchObject({ verified: false, code: 'listing_invalid' })
  })

  it('tells a refused evidence fetch for a limit apart: the service busy, or this user too fast', async () => {
    expect(await setup({ evidenceStatus: 429, evidenceCode: 'search_busy' }).verify()).toMatchObject({ verified: false, code: 'busy' })
    expect(await setup({ evidenceStatus: 429, evidenceCode: 'endpoint_rate_limited' }).verify()).toMatchObject({ code: 'busy' })
    expect(await setup({ evidenceStatus: 429, evidenceCode: 'rate_limited' }).verify()).toMatchObject({ code: 'too_fast' })
    expect(await setup({ evidenceStatus: 502, evidenceCode: 'vm_attest_unavailable' }).verify()).toMatchObject({ code: 'unavailable' })
  })

  it('gives up on evidence that does not arrive in time (no verdict)', async () => {
    const verdict = await setup({ hang: true }).verify()
    expect(verdict).toMatchObject({ verified: false, code: 'timeout' })
    expect(verdict.reason).toMatch(/did not arrive within/)
  })

  it('with the bundle’s pins, a listing of an endpoint they do not name is refused before anything is fetched', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 500 }))
    const attestor = createAttestor({ fetch: fetch as unknown as typeof globalThis.fetch, dcapBytes: async () => DCAP })
    const verdict = await attestor.verifySearchInstance({ listing: listing(), endpointId: ENDPOINT_ID, instanceId: INSTANCE.instance_id, origin: ORIGIN })
    expect(verdict).toMatchObject({ verified: false, code: 'listing_invalid' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('with no key or endpoint id pinned, nothing is fetched and nothing verifies', async () => {
    const { verify, requests } = setup({ pins: { measurementKeys: [], endpointIds: [ENDPOINT_ID], machineTypes: ['c3-standard-4'] } })
    expect(await verify()).toMatchObject({ verified: false, code: 'unavailable', reason: 'no measurement key and endpoint id are pinned in this build' })
    expect(requests).toHaveLength(0)
  })
})
