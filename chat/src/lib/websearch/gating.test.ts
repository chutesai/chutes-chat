/**
 * The search's gate on the VM check, end to end through the real attestation path: client.ts → attest-client (no
 * Worker under node, so attest-core runs on this thread) → vm-attest.ts → chutes-attest-web. Only the package's
 * `verifyVmEndpointInstance` is stubbed (a real pass needs an Intel-signed quote over the browser's nonce; the check
 * itself is vm-attest.test.ts's and chutes-attest's), so what runs here is how its answer becomes a verdict and
 * whether the page seals to the key: a pass, an expired pass, and a pass whose `/attest` key is not the listed one.
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VmEndpointInput, VmEndpointOptions, VmEndpointResult } from 'chutes-attest-web'

const state = vi.hoisted(() => ({
  result: null as null | ((input: VmEndpointInput, options: VmEndpointOptions) => Partial<VmEndpointResult> & { publicKeyB64?: string | null }),
  calls: [] as Array<{ input: VmEndpointInput; options: VmEndpointOptions }>,
}))

vi.mock('chutes-attest-web', async (importOriginal) => {
  const original = await importOriginal<typeof import('chutes-attest-web')>()
  return {
    ...original,
    dcapLoaded: () => true,
    verifyVmEndpointInstance: vi.fn(async (input: VmEndpointInput, options: VmEndpointOptions): Promise<VmEndpointResult> => {
      state.calls.push({ input, options })
      const { publicKeyB64, ...result } = state.result!(input, options)
      return {
        verified: false,
        code: 'unavailable',
        reason: [],
        validUntil: null,
        ...result,
        details: { instanceId: input.instanceId, publicKeyB64: publicKeyB64 ?? null, registers: null, tcbStatus: 'UpToDate', advisoryIds: [], matched: null, rows: [] },
      }
    }),
  }
})

// A pinned key for this test (the bundle pins none).
vi.mock('./pin', () => {
  const SEARCH_PINS = { measurementKeys: ['L1/FAynrXmW4XpS6pJ+GLnIS111q6NuowPaFWaoMKp4='], endpointIds: ['6b1c0e7e-4d0b-4f2a-9a57-1f3d2c8b9e40'], machineTypes: ['c3-standard-4'] }
  return { SEARCH_PINS, searchPinned: (pins = SEARCH_PINS) => pins.measurementKeys.length > 0 && pins.endpointIds.length > 0 && pins.machineTypes.length > 0 }
})

import { auth } from '../auth'
import { b64encode, hex } from '../e2e/bytes'
import { loadMlkem } from '../e2e/mlkem'
import { resetSearch, searchWeb, SearchToolError } from './client'
import { SEARCH_MESSAGES } from './refusals'
import { createFakeSearch, FAKE_ENDPOINT_ID } from './testing/fake-search'

let fake: ReturnType<typeof createFakeSearch>

beforeAll(async () => {
  await loadMlkem(new Uint8Array(readFileSync(new URL('../e2e/mlkem.wasm', import.meta.url))))
})

beforeEach(() => {
  resetSearch()
  state.calls = []
  fake = createFakeSearch({ instances: 1 })
  vi.stubGlobal('fetch', vi.fn(fake.fetch))
  auth.updateUser({ id: 'u', chutes_user_id: 'u', chutes_connected: true, has_encryption_pin: true, is_active: true, e2e_inference: true, web_search_enabled: true })
  auth.setCsrfToken('csrf')
})

afterEach(() => {
  vi.unstubAllGlobals()
  auth._resetForTests()
})

const listedKey = () => b64encode(fake.instances[0]!.publicKey)
const posts = () => fake.requests.filter((r) => r.path === '/api/chat/search/e2e')

describe('the VM check gates the search', () => {
  it('a pass on the listed key: the verifier got the listing, the pins and the browser’s nonce; the query is sent', async () => {
    state.result = () => ({ verified: true, code: 'ok', validUntil: Date.now() + 900_000, publicKeyB64: listedKey() })
    const answer = await searchWeb({ query: 'q' })
    expect(answer.instanceId).toBe(fake.instances[0]!.instanceId)
    expect(posts()).toHaveLength(1)
    const [{ input, options }] = state.calls as [{ input: VmEndpointInput; options: VmEndpointOptions }]
    expect(input.instanceId).toBe(fake.instances[0]!.instanceId)
    expect(input.endpointId).toBe(FAKE_ENDPOINT_ID)
    expect(options.imageSha256s).toBeUndefined()
    expect(input.listing).toBeInstanceOf(Uint8Array)
    expect(JSON.parse(new TextDecoder().decode(input.listing as Uint8Array)).instances[0].e2e_pubkey).toBe(listedKey())
    expect(input.nonce).toHaveLength(32)
    // The evidence was asked for exactly the bytes the verifier checks the quote against.
    expect(new URL(fake.evidence[0]!, 'http://chat.test').searchParams.get('nonce')).toBe(hex(input.nonce))
    expect(options).toMatchObject({ measurementKeys: ['L1/FAynrXmW4XpS6pJ+GLnIS111q6NuowPaFWaoMKp4='], machineTypes: ['c3-standard-4'], maxAgeSeconds: 900 })
  })

  it('an expired pass is no pass: nothing is sent', async () => {
    state.result = () => ({ verified: true, code: 'ok', validUntil: Date.now() - 1, publicKeyB64: listedKey() })
    const error = await searchWeb({ query: 'q' }).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(SearchToolError)
    expect((error as SearchToolError).message).toBe(SEARCH_MESSAGES.unverified)
    expect(posts()).toHaveLength(0)
  })

  it('a pass for another key than the listed one: nothing is sent', async () => {
    state.result = () => ({ verified: true, code: 'ok', validUntil: Date.now() + 900_000, publicKeyB64: b64encode(new Uint8Array(1184).fill(3)) })
    const error = await searchWeb({ query: 'q' }).then(() => null, (e: unknown) => e)
    expect((error as SearchToolError).message).toBe(SEARCH_MESSAGES.unverified)
    expect(posts()).toHaveLength(0)
  })

  it('a refusal, or no verdict, sends nothing', async () => {
    state.result = () => ({ verified: false, code: 'measurements_unmatched', reason: ['measurements: no entry'] })
    expect(((await searchWeb({ query: 'q' }).then(() => null, (e: unknown) => e)) as SearchToolError).message).toBe(SEARCH_MESSAGES.unverified)
    resetSearch()
    state.result = () => ({ verified: false, code: 'timeout', reason: ['no answer'] })
    expect(((await searchWeb({ query: 'q' }).then(() => null, (e: unknown) => e)) as SearchToolError).message).toBe(SEARCH_MESSAGES.unavailable)
    expect(posts()).toHaveLength(0)
  })
})
