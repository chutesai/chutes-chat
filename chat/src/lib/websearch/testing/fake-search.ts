/**
 * A stand-in for our search relay, the vms validator and the search VM's gate in unit tests: `fetch` answering
 * `/api/chat/search/instances` and `/api/chat/search/e2e` the way they do (E2E v2 for real: the request is opened with
 * the instance's secret key and checked against its bindings and its listed nonce, the answer sealed to the request's
 * response key and bound to its digest). Test-only.
 */

import { b64decode, b64encode, concat, gunzip, gzip, sha256, utf8 } from '../../e2e/bytes'
import { mlkemDecaps, mlkemEncaps, mlkemKeypair } from '../../e2e/mlkem'
import { deriveKey, open, seal } from '../../e2e/v1'
import { AAD_ANSWER_V2, AAD_REQUEST_V2, INFO_REQUEST_V2, INFO_RESPONSE_V2, type V2Envelope } from '../v2'

export const FAKE_ENDPOINT_ID = '6b1c0e7e-4d0b-4f2a-9a57-1f3d2c8b9e40'

export interface SearchBehaviour {
  /** Refuse the next N searches' nonces as the validator does (403 endpoint_nonce_invalid). */
  refuseNonces?: number
  /** Refuse the next `times` searches with this validator code (default 403 endpoint_nonce_invalid). */
  refuseFirst?: { status: number; code: string; times: number }
  /** From this listing on (1 = the first), every instance has a new key (a VM that rebooted). */
  rotateKeysFrom?: number
  /** Called before each listing is answered, with its number (1 = the first). */
  onListing?: (count: number) => void
  /** After a resend, answer this gate refusal (e.g. e2e_v2_replayed) instead of running the search. */
  afterResend?: { status: number; code: string }
  /** Every search answers this unsealed refusal. */
  refusal?: { status: number; code: string; retryAfter?: string }
  /** The sealed status of the adapter's answer, and the HTTP status the relay presents (default: the sealed one). */
  sealedStatus?: number
  presentedStatus?: number
  /** The adapter's answer body (JSON value), instead of results for the query. */
  answer?: unknown
  /** An unsealed 200 JSON answer (a relay pretending to be the VM). */
  plain200?: boolean
  /** The listing's routes, and its status. */
  routes?: Array<{ path: string; stream: boolean }>
  listingStatus?: number
  /** The listing refusal's code (default search_unavailable). */
  listingCode?: string
  /** The endpoint id the listing names (default FAKE_ENDPOINT_ID). */
  endpointId?: string
  /** Wait for the fetch's abort before answering a search. */
  hang?: boolean
}

export interface OpenedSearch {
  envelope: V2Envelope
  blobSha256: string
  nonce: string
  instanceId: string
}

export function createFakeSearch(options: { instances?: number; behaviour?: SearchBehaviour } = {}) {
  const behaviour: SearchBehaviour = options.behaviour ?? {}
  const instances = Array.from({ length: options.instances ?? 2 }, (_, index) => {
    const { publicKey, secretKey } = mlkemKeypair()
    return { instanceId: String(5813945712345678901n + BigInt(index)), publicKey, secretKey }
  })
  const listed = new Map<string, Set<string>>()
  const searches: OpenedSearch[] = []
  const blobs: Uint8Array[] = []
  const requests: Array<{ path: string; headers: Record<string, string>; body: Uint8Array | null }> = []
  let listings = 0
  let nonceCounter = 0
  let resent = false
  let rotated = false
  const evidence: string[] = []

  const listingBody = () => {
    listings += 1
    if (behaviour.rotateKeysFrom !== undefined && listings >= behaviour.rotateKeysFrom && !rotated) {
      rotated = true
      for (const instance of instances) Object.assign(instance, mlkemKeypair())
    }
    return {
      endpoint_id: behaviour.endpointId ?? FAKE_ENDPOINT_ID,
      kind: 'tdx_vm',
      owner_id: '0b9a8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d',
      mode: 'isolated',
      routes: behaviour.routes ?? [{ path: '/v1/search', stream: false }],
      callers: ['1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5'],
      vm: { image_sha256: 'a'.repeat(64), measurement_key_sha256: 'b'.repeat(64), machine_type: 'c3-standard-4', region: 'us-central1' },
      measurements: [],
      instances: instances.map((instance) => {
        const nonces = Array.from({ length: 3 }, () => `nonce-${(nonceCounter += 1)}`)
        listed.set(instance.instanceId, new Set([...(listed.get(instance.instanceId) ?? []), ...nonces]))
        return {
          instance_id: instance.instanceId,
          gce: { project_number: '487213596071', zone: 'us-central1-a', instance_id: instance.instanceId },
          e2e_pubkey: b64encode(instance.publicKey),
          nonces,
        }
      }),
      nonce_expires_in: 60,
    }
  }

  const sealAnswer = async (envelope: V2Envelope, blob: Uint8Array, status: number, body: Uint8Array) => {
    const { ciphertext, sharedSecret } = mlkemEncaps(b64decode(envelope.e2e_response_pk))
    const key = await deriveKey(sharedSecret, ciphertext, INFO_RESPONSE_V2)
    const plain = await gzip(concat(utf8(`{"v":2,"status":${status}}\n`), body))
    return concat(ciphertext, seal(key, plain, concat(utf8(AAD_ANSWER_V2), await sha256(blob))))
  }

  const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ detail: { code } }), { status, headers: { 'Content-Type': 'application/json', ...headers } })

  async function fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const path = new URL(url, 'http://chat.test').pathname
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, name) => { headers[name] = value })
    const body = init.body ? new Uint8Array(init.body as ArrayBuffer) : null
    requests.push({ path, headers, body })
    if (path === '/api/chat/search/evidence') {
      // The VM's /attest answer (the verifier is stubbed in the tests that reach this).
      evidence.push(url)
      const instance = instances.find((item) => item.instanceId === new URL(url, 'http://chat.test').searchParams.get('instance_id'))
      return new Response(JSON.stringify({ quote: 'AAAA', public_key: instance ? b64encode(instance.publicKey) : '' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (path === '/api/chat/search/instances') {
      behaviour.onListing?.(listings + 1)
      if (behaviour.listingStatus) return refusal(behaviour.listingStatus, behaviour.listingCode ?? 'search_unavailable')
      return new Response(JSON.stringify(listingBody()), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (path !== '/api/chat/search/e2e' || init.method !== 'POST' || !body) return new Response('{"detail": "Not Found"}', { status: 404 })
    if (behaviour.hang) {
      await new Promise<void>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))
    }
    if (behaviour.refusal) return refusal(behaviour.refusal.status, behaviour.refusal.code, behaviour.refusal.retryAfter ? { 'Retry-After': behaviour.refusal.retryAfter } : {})
    const instance = instances.find((item) => item.instanceId === headers['x-instance-id'])
    const nonces = instance ? listed.get(instance.instanceId) : undefined
    if (!instance || !nonces?.has(headers['x-e2e-nonce'] ?? '')) return refusal(403, 'endpoint_nonce_invalid')
    nonces.delete(headers['x-e2e-nonce']!)
    blobs.push(body)
    if (behaviour.refuseNonces) {
      behaviour.refuseNonces -= 1
      return refusal(403, 'endpoint_nonce_invalid')
    }
    if (behaviour.refuseFirst?.times) {
      behaviour.refuseFirst.times -= 1
      return refusal(behaviour.refuseFirst.status, behaviour.refuseFirst.code)
    }
    if (blobs.length > 1 && behaviour.afterResend && !resent) {
      resent = true
      return refusal(behaviour.afterResend.status, behaviour.afterResend.code)
    }
    // The gate: open, gunzip, the envelope and its bindings.
    const ct = body.subarray(0, 1088)
    let envelope: V2Envelope
    try {
      const key = await deriveKey(mlkemDecaps(ct, instance.secretKey), ct, INFO_REQUEST_V2)
      envelope = JSON.parse(new TextDecoder().decode(await gunzip(open(key, body.subarray(1088), utf8(AAD_REQUEST_V2))))) as V2Envelope
    } catch {
      return refusal(400, 'e2e_v2_undecryptable')
    }
    if (envelope.endpoint_id !== FAKE_ENDPOINT_ID) return refusal(403, 'e2e_v2_wrong_endpoint')
    if (envelope.instance_id !== instance.instanceId) return refusal(403, 'e2e_v2_wrong_instance')
    if (envelope.path !== headers['x-e2e-path']) return refusal(403, 'e2e_v2_wrong_path')
    const blobSha256 = Buffer.from(await sha256(body)).toString('hex')
    if (searches.some((search) => search.envelope.nonce === envelope.nonce)) return refusal(409, 'e2e_v2_replayed')
    searches.push({ envelope, blobSha256, nonce: headers['x-e2e-nonce']!, instanceId: instance.instanceId })
    if (behaviour.plain200) return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const query = String((envelope.body as { query?: unknown }).query ?? '')
    const answer = behaviour.answer ?? {
      results: [
        { url: `https://example.org/${encodeURIComponent(query)}`, title: `About ${query}`, snippet: `What the web says about ${query}.`, engine: 'duckduckgo' },
        { url: 'https://example.com/b', title: 'Second', snippet: 'Another.', engine: 'brave' },
      ],
      suggestions: [`${query} today`],
    }
    const status = behaviour.sealedStatus ?? 200
    const sealed = await sealAnswer(envelope, body, status, utf8(JSON.stringify(answer)))
    return new Response(sealed as BodyInit, { status: behaviour.presentedStatus ?? status, headers: { 'Content-Type': 'application/octet-stream' } })
  }

  return {
    fetch,
    instances,
    searches,
    blobs,
    requests,
    evidence,
    get listings() {
      return listings
    },
  }
}
