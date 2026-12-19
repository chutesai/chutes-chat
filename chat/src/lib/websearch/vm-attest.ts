/**
 * Verifying a web search VM before the page seals a query to its key. Runs in the attestation worker
 * (lib/e2e/attest-worker.ts) next to the inference verifier.
 *
 * The check is chutes-attest-web's `verifyVmEndpointInstance` (the exact-entry subset of chutes-vm-sdk's
 * `vm_verify`): the VM's `/attest` answer for 32 random bytes this worker chose, read under the gate's reader rules,
 * its key the listed one; Intel DCAP and the TDX policy over collateral fetched through our relay
 * (`/api/chat/e2e/pccs`, signed by Intel, checked against the pinned root); REPORTDATA = SHA-512("chutes-tdx-
 * endpoint-attest-v1" ‖ 0x00 ‖ nonce ‖ key); the listing's machine type a pinned one; and the quote's MRTD and RTMR0-3
 * an exact entry of a measurement document signed by a pinned key (websearch/pins.json) for the listed image.
 *
 * The listing must be the pinned endpoint's (`endpointId`, checked here against this worker's own pins and by the
 * verifier against the listing). Images are not pinned (`imageSha256s` unset): the pinned key signs documents only for
 * approved images, and an image is retired by rotating that key (pin.ts).
 *
 * Inputs and where they come from: the listing (the page passes the relay's bytes; the page trusts it for nothing the
 * check doesn't bind), the evidence (`GET /api/chat/search/evidence?instance_id&nonce`, the VM's `/attest` body
 * relayed byte for byte) and Intel's collateral. None of them carries a query. Each verification is kept as a
 * downloadable record (`bundle`): the listing, the nonce, the `/attest` body and the verdict, enough to check it again
 * offline.
 */

import { parseVmListing, verifyVmEndpointInstance, type Fetcher, type VerifierCache, type VmEndpointResult } from 'chutes-attest-web'
import { SEARCH_EVIDENCE } from '../api-paths'
import { b64decode, b64encode, hex, sha256Hex } from '../e2e/bytes'
import type { SearchVerdict, SearchVerifyRequest } from '../e2e/attest-types'
import { SEARCH_PINS, searchPinned, type SearchPins } from './pin'
import { readAtMost } from './read'
import { describeRefusal, readRefusal } from './refusals'

/** The VM's `/attest` reader takes at most 65,536 bytes; reading one more lets it refuse a longer answer itself. */
const MAX_ATTEST_BYTES = 65_536
/** The evidence request as a whole (the relay's own deadline toward the validator is 20 s). */
export const EVIDENCE_TIMEOUT_MS = 20_000
/** A verdict lasts at most this long (chutes-attest-web's maximum). */
export const SEARCH_VERDICT_MAX_AGE_S = 900
const INSTANCE_ID = /^[0-9]{1,20}$/
/** Downloadable records kept per instance, the most recent ones. */
const MAX_BUNDLES = 16

export interface VmAttestorOptions {
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  now: () => number
  /** Loads the pinned DCAP module (the inference attestor's loader: one module per worker). */
  ensureDcap: () => Promise<void>
  /** Intel's collateral cache, shared with the inference verifier. */
  cache: VerifierCache
  /** Maps a verifier URL onto the relay (attest-core's `relayUrl`); throws for anything else. */
  relayUrl: (url: string, origin: string) => string
  /** The pinned keys, endpoint ids and machine types (tests inject their own; production builds use SEARCH_PINS). */
  pins?: SearchPins
  verifierName: string
  /** The evidence nonce's random bytes (tests); else crypto.getRandomValues. */
  randomBytes?: (length: number) => Uint8Array
  /** The evidence request's time limit (tests); else EVIDENCE_TIMEOUT_MS. */
  evidenceTimeoutMs?: number
}

/** What the evidence download holds for one search VM: everything its verdict was reached on, and the verdict. */
export interface SearchEvidenceBundle {
  format: 'chutes-chat.search-vm-evidence.v1'
  endpoint_id: string
  instance_id: string
  /** The validator's listing as relayed (its measurement documents and their signatures), base64. */
  listing_b64: string
  /** The 32 random bytes the quote must bind, hex. */
  nonce: string
  /** The VM's `/attest` answer as relayed, base64. */
  attest_b64: string
  fetched_at: number
  pins: { measurement_keys: string[]; endpoint_ids: string[]; machine_types: string[] }
  verdict: SearchVerdict
}

function verdictOf(request: SearchVerifyRequest, result: VmEndpointResult, at: number, verifier: string, signer: string | null): SearchVerdict {
  const matched = result.details.matched
  const registers = result.details.registers
  return {
    endpointId: request.endpointId,
    instanceId: request.instanceId,
    // On a pass, the VM's /attest key, which the check requires to be the listed one: the key the page may seal to.
    e2ePubkey: result.verified ? result.details.publicKeyB64 : null,
    verified: result.verified && result.validUntil !== null && result.validUntil > at,
    code: result.code,
    reason: result.reason.join('; ').slice(0, 1000),
    validUntil: result.verified ? result.validUntil : null,
    verifiedAt: at,
    tcbStatus: result.details.tcbStatus,
    matched: matched ? { documentSha256: matched.documentSha256, entryIndex: matched.entryIndex, machineType: matched.machineType, imageSha256: matched.imageSha256 } : null,
    measurementKeySha256: matched ? signer : null,
    mrtd: registers?.mrtd ?? null,
    rtmr0: registers?.rtmr0 ?? null,
    verifier,
  }
}

function noVerdict(request: SearchVerifyRequest, code: string, reason: string, at: number, verifier: string): SearchVerdict {
  return {
    endpointId: request.endpointId,
    instanceId: request.instanceId,
    e2ePubkey: null,
    verified: false,
    code,
    reason: reason.slice(0, 1000),
    validUntil: null,
    verifiedAt: at,
    tcbStatus: null,
    matched: null,
    measurementKeySha256: null,
    mrtd: null,
    rtmr0: null,
    verifier,
  }
}

/** The fingerprint (SHA-256 of the 32 raw bytes) of the pinned key whose signature over the document verifies. */
async function signerOf(listing: Uint8Array, endpointId: string, documentIndex: number, keys: readonly string[]): Promise<string | null> {
  try {
    const document = parseVmListing(listing, endpointId).documents[documentIndex]
    if (!document) return null
    const signature = b64decode(document.signatureB64)
    for (const key of keys) {
      const raw = b64decode(key)
      const imported = await crypto.subtle.importKey('raw', raw as BufferSource, { name: 'Ed25519' }, false, ['verify'])
      if (await crypto.subtle.verify({ name: 'Ed25519' }, imported, signature as BufferSource, document.raw as BufferSource)) return await sha256Hex(raw)
    }
  } catch {
    return null
  }
  return null
}

export function createVmAttestor(options: VmAttestorOptions) {
  const pins = options.pins ?? SEARCH_PINS
  const bundles = new Map<string, SearchEvidenceBundle>()

  const keep = (bundle: SearchEvidenceBundle) => {
    bundles.delete(bundle.instance_id)
    bundles.set(bundle.instance_id, bundle)
    while (bundles.size > MAX_BUNDLES) bundles.delete(bundles.keys().next().value!)
  }

  /** One instance's verdict. Never throws: a failure is a verdict that is not verified. */
  async function verifySearchInstance(request: SearchVerifyRequest): Promise<SearchVerdict> {
    const at = options.now()
    const name = options.verifierName
    if (!searchPinned(pins)) return noVerdict(request, 'unavailable', 'no measurement key and endpoint id are pinned in this build', at, name)
    // Only the pinned endpoint's listing is verified at all (nothing is fetched for another).
    if (!pins.endpointIds.includes(request.endpointId)) return noVerdict(request, 'listing_invalid', 'the listing is not the pinned search endpoint\'s', at, name)
    if (!INSTANCE_ID.test(request.instanceId)) return noVerdict(request, 'not_listed', 'the instance id is not a GCE instance id', at, name)
    // 32 bytes this browser chose: the quote must bind them (REPORTDATA), so the relay can't replay old evidence.
    const nonce = options.randomBytes ? options.randomBytes(32) : crypto.getRandomValues(new Uint8Array(32))
    let attest: Uint8Array
    let fetchedAt: number
    const limit = options.evidenceTimeoutMs ?? EVIDENCE_TIMEOUT_MS
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new DOMException('the evidence took too long', 'TimeoutError')), limit)
    try {
      await options.ensureDcap()
      const url = `${request.origin}${SEARCH_EVIDENCE}?${new URLSearchParams({ instance_id: request.instanceId, nonce: hex(nonce) })}`
      const response = await options.fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: deadline.signal })
      if (!response.ok) {
        // A limit (this user's `rate_limited`, or the service's `search_busy` and the validator's) is told apart, so
        // the page can say "busy" or "too fast"; anything else is no verdict.
        const { bytes, over } = await readAtMost(response, 64 * 1024)
        const refusal = readRefusal(response.status, over ? new Uint8Array(0) : bytes, response.headers.get('Retry-After'))
        const code = refusal.code === 'rate_limited' ? 'too_fast' : describeRefusal(refusal).kind === 'rate_limited' ? 'busy' : 'unavailable'
        return noVerdict(request, code, `the search VM's evidence answered ${response.status}${refusal.code ? ` ${refusal.code}` : ''}`, at, name)
      }
      // At most one byte over the reader's bound: the verifier refuses a longer answer (attest_invalid).
      attest = (await readAtMost(response, MAX_ATTEST_BYTES)).bytes
      fetchedAt = options.now()
    } catch (error) {
      if (deadline.signal.aborted) return noVerdict(request, 'timeout', `the search VM's evidence did not arrive within ${Math.round(limit / 1000)} s`, at, name)
      return noVerdict(request, 'unavailable', `could not fetch the search VM's evidence: ${(error as Error)?.message ?? 'error'}`, at, name)
    } finally {
      clearTimeout(timer)
    }
    const fetcher: Fetcher = async (url, init) =>
      options.fetch(options.relayUrl(url, request.origin), {
        method: init.method,
        headers: { ...(init.headers ?? {}) },
        body: init.body as BodyInit | undefined,
        signal: init.signal,
        credentials: 'same-origin',
        redirect: 'error',
      })
    const result = await verifyVmEndpointInstance(
      { listing: request.listing, endpointId: request.endpointId, instanceId: request.instanceId, attest, nonce, fetchedAt },
      {
        measurementKeys: [...pins.measurementKeys],
        machineTypes: [...pins.machineTypes],
        // imageSha256s stays unset (see above).
        fetcher,
        pccsUrl: `${request.origin}/api/chat/e2e/pccs`,
        cache: options.cache,
        now: options.now(),
        maxAgeSeconds: SEARCH_VERDICT_MAX_AGE_S,
      },
    )
    const matched = result.details.matched
    const signer = matched ? await signerOf(request.listing, request.endpointId, matched.documentIndex, pins.measurementKeys) : null
    const verdict = verdictOf(request, result, options.now(), name, signer)
    keep({
      format: 'chutes-chat.search-vm-evidence.v1',
      endpoint_id: request.endpointId,
      instance_id: request.instanceId,
      listing_b64: b64encode(request.listing),
      nonce: hex(nonce),
      attest_b64: b64encode(attest),
      fetched_at: Math.floor(fetchedAt / 1000),
      pins: { measurement_keys: [...pins.measurementKeys], endpoint_ids: [...pins.endpointIds], machine_types: [...pins.machineTypes] },
      verdict,
    })
    return verdict
  }

  return {
    verifySearchInstance,
    /** The last verification of the instance as a downloadable record (public material only), or null. */
    bundle(instanceId: string): SearchEvidenceBundle | null {
      return bundles.get(instanceId) ?? null
    },
  }
}
