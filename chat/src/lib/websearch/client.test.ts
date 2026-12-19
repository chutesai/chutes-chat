/**
 * One web search end to end against a stand-in relay, validator and gate whose VM opens and seals E2E v2 for real
 * (testing/fake-search.ts). The VM check itself is vm-attest.test.ts's: here the attestation worker's answer is
 * stubbed, and a test key is "pinned" by mocking pin.ts (the bundle pins none).
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SearchVerdict, SearchVerifyRequest } from '../e2e/attest-types'

const state = vi.hoisted(() => ({
  pinned: true,
  verdict: null as null | ((request: SearchVerifyRequest) => Partial<SearchVerdict>),
  verifications: [] as SearchVerifyRequest[],
  /** Runs right after the query is sealed (a Stop at that moment). */
  onSeal: null as null | (() => void),
}))

vi.mock('./v2', async (importOriginal) => {
  const original = await importOriginal<typeof import('./v2')>()
  return {
    ...original,
    sealV2Request: vi.fn(async (...args: Parameters<typeof original.sealV2Request>) => {
      const sealed = await original.sealV2Request(...args)
      state.onSeal?.()
      return sealed
    }),
  }
})

vi.mock('./pin', () => ({
  SEARCH_PINS: { measurementKeys: ['test-key'], endpointIds: ['6b1c0e7e-4d0b-4f2a-9a57-1f3d2c8b9e40'], machineTypes: ['c3-standard-4'] },
  searchPinned: () => state.pinned,
}))

vi.mock('../e2e/attest-client', () => ({
  verifySearchInstance: vi.fn(async (request: SearchVerifyRequest): Promise<SearchVerdict> => {
    state.verifications.push(request)
    const listed = JSON.parse(new TextDecoder().decode(request.listing)) as { instances: Array<{ instance_id: string; e2e_pubkey: string }> }
    const key = listed.instances.find((item) => item.instance_id === request.instanceId)!.e2e_pubkey
    const base: SearchVerdict = {
      endpointId: request.endpointId, instanceId: request.instanceId, e2ePubkey: key, verified: true, code: 'ok', reason: '', validUntil: Date.now() + 900_000,
      verifiedAt: Date.now(), tcbStatus: 'UpToDate', matched: { documentSha256: 'a'.repeat(64), entryIndex: 0, machineType: 'c3-standard-4', imageSha256: 'b'.repeat(64) },
      measurementKeySha256: 'c'.repeat(64), mrtd: 'd'.repeat(96), rtmr0: 'e'.repeat(96), verifier: 'test',
    }
    return { ...base, ...(state.verdict?.(request) ?? {}) }
  }),
  verifyListedInstances: vi.fn(),
  evidenceBundle: vi.fn(async () => null),
  stopAttestation: vi.fn(),
}))

import { auth } from '../auth'
import { cancelRunningCalls, resumeRelayCalls } from '../api'
import { loadMlkem } from '../e2e/mlkem'
import { _setSearchClockForTests, parseSearchAnswer, resetSearch, searchQuery, searchRecordOf, searchWeb, SearchToolError } from './client'
import { lastSearchVerdict } from './served'
import { SEARCH_MESSAGES } from './refusals'
import { createFakeSearch, FAKE_ENDPOINT_ID, type SearchBehaviour } from './testing/fake-search'

beforeAll(async () => {
  await loadMlkem(new Uint8Array(readFileSync(new URL('../e2e/mlkem.wasm', import.meta.url))))
})

let fake: ReturnType<typeof createFakeSearch>
let now = Date.now()

function install(behaviour: SearchBehaviour = {}, instances = 2) {
  fake = createFakeSearch({ instances, behaviour })
  vi.stubGlobal('fetch', vi.fn(fake.fetch))
}

const searchPosts = () => fake.requests.filter((r) => r.path === '/api/chat/search/e2e')

async function failure(promise: Promise<unknown>): Promise<SearchToolError> {
  const error = await promise.then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(SearchToolError)
  return error as SearchToolError
}

beforeEach(() => {
  resetSearch()
  now = Date.now()
  _setSearchClockForTests(() => now)
  state.pinned = true
  state.verdict = null
  state.verifications = []
  state.onSeal = null
  auth.updateUser({ id: 'u', chutes_user_id: 'u', chutes_connected: true, has_encryption_pin: true, is_active: true, e2e_inference: true, web_search_enabled: true })
  auth.setCsrfToken('csrf')
})

afterEach(() => {
  vi.unstubAllGlobals()
  _setSearchClockForTests(null)
  auth._resetForTests()
})

describe('searchWeb', () => {
  it('seals the query to a verified VM and opens its answer; nothing on the wire carries the query', async () => {
    install()
    const answer = await searchWeb({ query: '  secret topic  ' })
    expect(answer.query).toBe('secret topic')
    expect(answer.results.map((r) => r.url)).toEqual(['https://example.org/secret%20topic', 'https://example.com/b'])
    expect(answer.results[0]).toMatchObject({ title: 'About secret topic', engine: 'duckduckgo' })
    expect(answer.suggestions).toEqual(['secret topic today'])
    // What the VM opened: the bindings and the body.
    const [opened] = fake.searches
    expect(opened!.envelope).toMatchObject({ v: 2, endpoint_id: FAKE_ENDPOINT_ID, instance_id: answer.instanceId, path: '/v1/search', stream: false, body: { query: 'secret topic', max_results: 8 } })
    expect(Math.abs(opened!.envelope.ts - Date.now())).toBeLessThan(60_000)
    // The verification asked for the instance the search went to, with the relay's listing bytes.
    expect(state.verifications.map((v) => [v.instanceId, v.endpointId])).toEqual([[answer.instanceId, FAKE_ENDPOINT_ID]])
    const [post] = searchPosts()
    expect(post!.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-instance-id': answer.instanceId, 'x-e2e-path': '/v1/search', 'x-csrf-token': 'csrf' })
    expect(post!.headers['x-e2e-nonce']).toMatch(/^nonce-\d+$/)
    for (const request of fake.requests) {
      expect(new TextDecoder().decode(request.body ?? new Uint8Array()).includes('secret topic')).toBe(false)
    }
  })

  it('reuses a verdict for at most 900 s and its listing until the nonces expire', async () => {
    install()
    const first = await searchWeb({ query: 'one' })
    const second = await searchWeb({ query: 'two' })
    expect(second.instanceId).toBe(first.instanceId)
    expect(state.verifications).toHaveLength(1)
    expect(fake.listings).toBe(1)
    now += 56_000 // the listing (60 s, less 5 s) is used up
    await searchWeb({ query: 'three' })
    expect(fake.listings).toBe(2)
    expect(state.verifications).toHaveLength(1)
    state.verdict = () => ({ validUntil: now + 1_000_000 })
    now += 900_000 // the verdict is past its validUntil
    await searchWeb({ query: 'four' })
    expect(state.verifications).toHaveLength(2)
  })

  it('sends nothing when no listed VM verifies, and remembers a refusal for a minute', async () => {
    install()
    state.verdict = () => ({ verified: false, code: 'measurements_unmatched', validUntil: null, e2ePubkey: null })
    const error = await failure(searchWeb({ query: 'q' }))
    expect(error).toMatchObject({ kind: 'e2e_unavailable', message: SEARCH_MESSAGES.unverified })
    expect(searchPosts()).toHaveLength(0)
    expect(state.verifications).toHaveLength(2)
    await failure(searchWeb({ query: 'q' }))
    expect(state.verifications).toHaveLength(2)
    // No verdict at all (evidence missing): unavailable, and asked again next time.
    resetSearch()
    state.verdict = () => ({ verified: false, code: 'unavailable', validUntil: null, e2ePubkey: null })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    await failure(searchWeb({ query: 'q' }))
    expect(searchPosts()).toHaveLength(0)
  })

  it('never seals to a key other than the one the verdict names', async () => {
    install()
    state.verdict = () => ({ e2ePubkey: 'A'.repeat(1580) + '==' })
    await failure(searchWeb({ query: 'q' }))
    expect(searchPosts()).toHaveLength(0)
  })

  it('after a refused nonce, sends the same blob once more to the same instance with a fresh nonce', async () => {
    install({ refuseNonces: 1 })
    const answer = await searchWeb({ query: 'q' })
    const posts = searchPosts()
    expect(posts).toHaveLength(2)
    expect(Buffer.from(posts[1]!.body!).equals(Buffer.from(posts[0]!.body!))).toBe(true)
    expect(posts[1]!.headers['x-instance-id']).toBe(posts[0]!.headers['x-instance-id'])
    expect(posts[1]!.headers['x-e2e-nonce']).not.toBe(posts[0]!.headers['x-e2e-nonce'])
    expect(answer.instanceId).toBe(posts[0]!.headers['x-instance-id'])
    expect(fake.listings).toBe(2)
  })

  it('a resend answered replayed or stale ran at most once: no third send', async () => {
    install({ refuseNonces: 1, afterResend: { status: 409, code: 'e2e_v2_replayed' } })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.ranOnce })
    expect(searchPosts()).toHaveLength(2)
  })

  it('refuses an answer whose presented status is not the sealed one, and an unsealed 200', async () => {
    install({ presentedStatus: 201 })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.undecryptable })
    resetSearch()
    install({ plain200: true })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.undecryptable })
  })

  it('shows fixed sentences for the adapter’s sealed errors and every refusal, never their text', async () => {
    install({ sealedStatus: 400, answer: { error: 'internal detail from the VM' } })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ kind: 'bad_request', message: SEARCH_MESSAGES.refused })
    for (const [refusal, message] of [
      [{ status: 503, code: 'e2e_v2_busy', retryAfter: '5' }, SEARCH_MESSAGES.busy],
      [{ status: 429, code: 'endpoint_monthly_limit' }, SEARCH_MESSAGES.limit],
      [{ status: 503, code: 'search_unavailable' }, SEARCH_MESSAGES.unavailable],
      [{ status: 502, code: 'e2e_v2_app_failed' }, SEARCH_MESSAGES.failed],
      [{ status: 400, code: 'e2e_v2_stale' }, SEARCH_MESSAGES.clock],
    ] as const) {
      resetSearch()
      install({ refusal })
      expect(await failure(searchWeb({ query: 'q' })), refusal.code).toMatchObject({ message })
    }
  })

  it('forgets a VM whose key changed, so the next search verifies again', async () => {
    install()
    await searchWeb({ query: 'q' })
    fake = createFakeSearch({ behaviour: { refusal: { status: 502, code: 'vm_key_changed' } } })
    vi.stubGlobal('fetch', vi.fn(fake.fetch))
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    expect([fake.listings, state.verifications.length]).toEqual([0, 1])
    await failure(searchWeb({ query: 'q' }))
    expect([fake.listings, state.verifications.length]).toEqual([1, 2])
  })

  it('Stop aborts a running search, and sign-out stops it too', async () => {
    install({ hang: true })
    const controller = new AbortController()
    const running = searchWeb({ query: 'q', signal: controller.signal })
    await vi.waitFor(() => expect(searchPosts()).toHaveLength(1))
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })

    const second = searchWeb({ query: 'q' })
    await vi.waitFor(() => expect(searchPosts()).toHaveLength(2))
    await cancelRunningCalls(100)
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    // Signing out: nothing new starts until the session is cleared.
    await expect(searchWeb({ query: 'q' })).rejects.toMatchObject({ name: 'AbortError' })
    expect(searchPosts()).toHaveLength(2)
    resumeRelayCalls()
  })

  it('is off without a pinned key, and refuses an empty query; a listing without the route is unusable', async () => {
    install()
    state.pinned = false
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.off })
    state.pinned = true
    expect(await failure(searchWeb({ query: '   ' }))).toMatchObject({ message: SEARCH_MESSAGES.empty })
    expect(fake.requests).toHaveLength(0)
    install({ routes: [{ path: '/v1/search', stream: true }] })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    install({ listingStatus: 503 })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    expect(searchPosts()).toHaveLength(0)
  })
})

describe('what the drawer and the reply learn about the VM', () => {
  it('a search returns its verdict, records it as the last one, and makes the reply’s record of it', async () => {
    install()
    const answer = await searchWeb({ query: 'q' })
    expect(answer.verdict).toMatchObject({ verified: true, instanceId: answer.instanceId, endpointId: FAKE_ENDPOINT_ID })
    expect(lastSearchVerdict()).toEqual({ verdict: answer.verdict, chatId: null })
    expect(searchRecordOf(answer.verdict)).toEqual({
      endpoint_id: FAKE_ENDPOINT_ID,
      instance_id: answer.instanceId,
      verified_at: new Date(answer.verdict.verifiedAt).toISOString(),
      document_sha256: 'a'.repeat(64),
      entry_index: 0,
      machine_type: 'c3-standard-4',
      image_sha256: 'b'.repeat(64),
      measurement_key_sha256: 'c'.repeat(64),
      mrtd: 'd'.repeat(96),
      rtmr0: 'e'.repeat(96),
      tcb: 'UpToDate',
      verifier: 'test',
    })
    expect(searchRecordOf({ ...answer.verdict, verified: false })).toBeNull()
  })

  it('a VM that did not verify is the last verdict until a search goes to one that does', async () => {
    install()
    state.verdict = () => ({ verified: false, code: 'measurements_unmatched', validUntil: null, e2ePubkey: null })
    await failure(searchWeb({ query: 'q', chatId: 'chat-a' }))
    expect(lastSearchVerdict()).toMatchObject({ verdict: { verified: false, code: 'measurements_unmatched' }, chatId: 'chat-a' })
  })
})

describe('the gating paths', () => {
  it('a Stop while the query is being sealed sends nothing', async () => {
    install()
    const controller = new AbortController()
    state.onSeal = () => controller.abort()
    await expect(searchWeb({ query: 'q', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(searchPosts()).toHaveLength(0)
  })

  it('after 409 endpoint_instance_not_ready, the same blob goes once more to the same instance', async () => {
    install({ refuseFirst: { status: 409, code: 'endpoint_instance_not_ready', times: 1 } })
    const answer = await searchWeb({ query: 'q' })
    const posts = searchPosts()
    expect(posts).toHaveLength(2)
    expect(Buffer.from(posts[1]!.body!).equals(Buffer.from(posts[0]!.body!))).toBe(true)
    expect(posts.map((p) => p.headers['x-instance-id'])).toEqual([answer.instanceId, answer.instanceId])
    expect(posts[1]!.headers['x-e2e-nonce']).not.toBe(posts[0]!.headers['x-e2e-nonce'])
  })

  it('a relisting that names the instance with another key: nothing more is sent, and the search may have run', async () => {
    install({ refuseFirst: { status: 409, code: 'endpoint_instance_not_ready', times: 1 }, rotateKeysFrom: 2 })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.ranOnce })
    expect(searchPosts()).toHaveLength(1)
    expect(fake.listings).toBe(2)
  })

  it('a listing used up during verification is fetched again; the instance must keep its key', async () => {
    install()
    // The verification takes the listing past its nonces' life.
    state.verdict = () => {
      now += 60_000
      return { validUntil: now + 900_000 }
    }
    await searchWeb({ query: 'q' })
    expect([fake.listings, searchPosts().length]).toEqual([2, 1])

    resetSearch()
    install({ rotateKeysFrom: 2 })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    expect([fake.listings, searchPosts().length]).toEqual([2, 0])
  })

  it('a verdict that expires between the choice and the sealing: nothing is sent', async () => {
    install({ onListing: (count) => { if (count === 2) now += 2_000 } })
    state.verdict = () => {
      now += 60_000
      return { validUntil: now + 1_000 }
    }
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    expect(searchPosts()).toHaveLength(0)
  })

  it('a sign-out while a listing is on its way: the listing is not kept, and the search stops', async () => {
    install({ onListing: (count) => { if (count === 1) resetSearch() } })
    await expect(searchWeb({ query: 'q' })).rejects.toMatchObject({ name: 'AbortError' })
    expect(state.verifications).toHaveLength(0)
    await searchWeb({ query: 'q' })
    expect(fake.listings).toBe(2)
  })

  it('a sign-out during verification: the verdict is not kept', async () => {
    install()
    state.verdict = () => {
      resetSearch()
      return {}
    }
    await expect(searchWeb({ query: 'q' })).rejects.toMatchObject({ name: 'AbortError' })
    state.verdict = null
    await searchWeb({ query: 'q' })
    expect(state.verifications).toHaveLength(2)
  })

  it('reads the relay’s bodies only up to their bounds', async () => {
    install()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/instances')) {
        // An endless listing: the read stops past 4 MiB.
        let sent = 0
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1 << 20
            controller.enqueue(new Uint8Array(1 << 20).fill(0x20))
            if (sent > 64 << 20) controller.error(new Error('read too far'))
          },
        }), { status: 200 })
      }
      return new Response('', { status: 404 })
    }))
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
  })

  it('treats the relay’s busy refusals as "try again shortly"', async () => {
    for (const refusal of [{ status: 429, code: 'search_busy', retryAfter: '2' }, { status: 429, code: 'endpoint_nonce_limit' }, { status: 503, code: 'endpoint_limiter_unavailable' }]) {
      resetSearch()
      install({ refusal })
      expect(await failure(searchWeb({ query: 'q' })), refusal.code).toMatchObject({ kind: 'rate_limited', message: SEARCH_MESSAGES.busy })
    }
    // The user's own limit reads differently from the service's.
    resetSearch()
    install({ refusal: { status: 429, code: 'rate_limited', retryAfter: '10' } })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ kind: 'rate_limited', message: SEARCH_MESSAGES.tooFast })
    resetSearch()
    install({ listingStatus: 429, listingCode: 'search_busy' })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.busy })
  })

  it('evidence refused for a limit stops the search with the busy or too-fast sentence (no other instance is tried)', async () => {
    for (const [code, message] of [['busy', SEARCH_MESSAGES.busy], ['too_fast', SEARCH_MESSAGES.tooFast]] as const) {
      resetSearch()
      state.verifications = []
      install()
      state.verdict = () => ({ verified: false, code, validUntil: null, e2ePubkey: null })
      expect(await failure(searchWeb({ query: 'q' })), code).toMatchObject({ kind: 'rate_limited', message })
      expect(state.verifications, code).toHaveLength(1)
      expect(searchPosts()).toHaveLength(0)
    }
    // Not remembered as a refusal: the next search verifies again.
    state.verdict = null
    await searchWeb({ query: 'q' })
    expect(state.verifications).toHaveLength(2)
  })

  it('refuses a listing of any endpoint but the pinned one: nothing is verified or sent', async () => {
    install({ endpointId: '2f0b6c1e-0000-4000-8000-000000000abc' })
    expect(await failure(searchWeb({ query: 'q' }))).toMatchObject({ message: SEARCH_MESSAGES.unavailable })
    expect(state.verifications).toHaveLength(0)
    expect(searchPosts()).toHaveLength(0)
  })
})

describe('the answer is untrusted text', () => {
  it('keeps http(s) links only, bounds and cleans every field', () => {
    const body = new TextEncoder().encode(JSON.stringify({
      results: [
        { url: 'javascript:alert(1)', title: 'x', snippet: 'x', engine: 'x' },
        { url: 'https://user:pw@example.com/', title: 'creds' },
        { url: 'https://example.com/a', title: `A\u0000\u202eB\n${'t'.repeat(400)}`, snippet: 's'.repeat(2000), engine: 'e'.repeat(100) },
        { url: 'https://example.com/a', title: 'duplicate' },
        { url: 'http://example.net/', title: 42 },
        ...Array.from({ length: 20 }, (_, i) => ({ url: `https://example.com/${i}`, title: `r${i}` })),
      ],
      suggestions: ['s1', 3, 's\u0007two', 'z\u200bero\ufeff \u061cmark \u{e0041}tag \ud800lone', 'a\ufe0fb\u{e0100}c\u115fd\u1160e\u3164f\u2800g\u034fh'],
    }))
    const { results, suggestions } = parseSearchAnswer(body)
    expect(results).toHaveLength(10)
    expect(results[0]!.url).toBe('https://example.com/a')
    expect(results[0]!.title.startsWith('A B t')).toBe(true)
    expect(results[0]!.title).toHaveLength(300)
    expect(results[0]!.snippet).toHaveLength(1500)
    expect(results[0]!.engine).toHaveLength(64)
    expect(results[1]).toMatchObject({ url: 'http://example.net/', title: 'http://example.net/' })
    expect(suggestions).toEqual(['s1', 's two', 'zero mark tag lone', 'abcdefgh'])
    expect(() => parseSearchAnswer(new TextEncoder().encode('{"results": "no"}'))).toThrow(SearchToolError)
    expect(() => parseSearchAnswer(new TextEncoder().encode('not json'))).toThrow(SearchToolError)
  })

  it('a query is trimmed and cut to 500 characters', () => {
    expect(searchQuery('  a  ')).toBe('a')
    expect([...searchQuery('é'.repeat(600))]).toHaveLength(500)
    expect(searchQuery(7)).toBe('')
  })
})
