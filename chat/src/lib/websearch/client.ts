/**
 * The web search the model's `web_search` tool runs: a search VM endpoint (SearXNG in Intel TDX VMs), reached through
 * the chat API's `/api/chat/search/*` relay, end to end encrypted from this browser.
 *
 * 1. `GET /api/chat/search/instances`: the endpoint's listing (relayed byte for byte, read with chutes-attest-web's
 *    `parseVmListing` for the endpoint id the bundle pins; a listing of any other endpoint is refused before anything
 *    is verified or sent): the instances, each with its ML-KEM-768 key and single-use admission nonces, the endpoint's
 *    routes and its signed measurement documents. One listing serves several searches: its nonces are used until
 *    `nonce_expires_in` less 5 s (the relay limits listings per user), and it is fetched again only then, when the
 *    chosen instance has no nonce left, or after a refusal that needs a fresh one.
 * 2. An instance whose key verified in the last 900 s (the verdict names the key; a new key is verified afresh),
 *    else the listed instances verified one by one in the attestation worker (vm-attest.ts), with 32 random bytes
 *    per verification. A decided refusal is remembered for 60 s. None verifies: nothing is sent.
 * 3. The query sealed with E2E v2 (v2.ts) to that key, bound to the endpoint, the instance, `/v1/search`,
 *    `stream: false`, a fresh nonce and this device's clock, and `POST /api/chat/search/e2e` with a listed nonce.
 * 4. The answer opened with the request's one-time key: its sealed status must be the HTTP status presented. Only a
 *    sealed 2xx is a result; every other answer is a fixed sentence (refusals.ts), never text from the relay or VM.
 *
 * After `endpoint_nonce_invalid` or `endpoint_instance_not_ready` the endpoint is listed again and **the same blob**
 * goes once more to the same instance (still listed with the key it attested) with a fresh nonce: the first attempt
 * may have run, so one search never runs twice (the SDK's rule). Stop aborts the fetch; a Stop while the query is
 * being sealed sends nothing. Sign-out forgets every listing and verdict, and a search still running then can't
 * store anything (the state's generation changed).
 *
 * The results are untrusted text from the open web: http(s) links only, titles at most 300 and snippets at most 1500
 * characters, at most 10, control and format characters (bidirectional and zero-width marks, tags) removed. Every
 * body from the relay is read only up to its bound.
 */

import { parseVmListing, type VmListing } from 'chutes-attest-web'
import { relayCallsHalted, trackRelayCall } from '../api'
import { SEARCH_E2E, SEARCH_INSTANCES } from '../api-paths'
import { auth } from '../auth'
import { verifySearchInstance } from '../e2e/attest-client'
import type { SearchVerdict } from '../e2e/attest-types'
import type { SearchVmRecord } from '../message-payload'
import { SEARCH_PINS, searchPinned } from './pin'
import { readBounded } from './read'
import { noteSearchVerdict } from './served'
import { describeRefusal, describeSealedStatus, readRefusal, resendAfter, SEARCH_MESSAGES, type SearchErrorKind } from './refusals'
import { sealV2Request, V2AnswerError } from './v2'

export const SEARCH_PATH = '/v1/search'
export const MAX_QUERY_CHARS = 500
/** Results asked for (the adapter takes 1 to 10). */
export const SEARCH_MAX_RESULTS = 8
const MAX_RESULTS = 10
const MAX_TITLE_CHARS = 300
const MAX_SNIPPET_CHARS = 1500
const MAX_ENGINE_CHARS = 64
const MAX_URL_CHARS = 2048
const MAX_SUGGESTIONS = 10
const MAX_LISTING_BYTES = 4 * 1024 * 1024
/** The relay passes at most 1 MiB of sealed answer. */
const MAX_ANSWER_BYTES = 1024 * 1024
const MAX_ANSWER_PLAINTEXT = 4 * 1024 * 1024
const MAX_REFUSAL_BYTES = 64 * 1024
const LISTING_MARGIN_MS = 5_000
const REFUSAL_TTL_MS = 60_000
/** Instances verified for one search at most, one after another. */
const MAX_VERIFICATIONS = 3
/** Verdict codes that decide nothing (asked again next time); every other code but `ok` is a refusal. */
const NO_VERDICT = new Set(['unavailable', 'timeout', 'clock', 'busy', 'too_fast'])

/** A search that did not give results: a fixed sentence for the user and the model, and the kind the tool row shows. */
export class SearchToolError extends Error {
  constructor(readonly kind: SearchErrorKind, message: string) {
    super(message)
    this.name = 'SearchToolError'
  }
}

export interface SearchResult {
  url: string
  title: string
  snippet: string
  engine: string
}

export interface SearchAnswer {
  query: string
  results: SearchResult[]
  suggestions: string[]
  /** The verified VM instance that answered. */
  instanceId: string
  /** Its verdict (what the reply records about the VM). */
  verdict: SearchVerdict
}

interface Listing {
  bytes: Uint8Array
  parsed: VmListing
  usableUntil: number
  nonces: Map<string, string[]>
}

type ListedVm = VmListing['instances'][number]

let clock: () => number = () => Date.now()
let listing: Listing | null = null
const verdicts = new Map<string, SearchVerdict>()
const refusedUntil = new Map<string, number>()
let preferred: string | null = null
/** Bumped by every reset (sign-out): work that started before it must not store anything afterwards. */
let generation = 0

const keyOf = (instanceId: string, e2ePubkey: string) => `${instanceId}\n${e2ePubkey}`

/** Forget listings and verdicts (sign-out, tests). */
export function resetSearch(): void {
  generation += 1
  listing = null
  verdicts.clear()
  refusedUntil.clear()
  preferred = null
}

auth.onAuthCleared(resetSearch)

/** Tests: a fixed clock. */
export function _setSearchClockForTests(now: (() => number) | null): void {
  clock = now ?? (() => Date.now())
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason instanceof Error || signal?.reason instanceof DOMException ? signal.reason : new DOMException('The search was stopped.', 'AbortError')
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof DOMException && error.name === 'AbortError')
}

/** `promise`, or the signal's abort, whichever comes first (the work itself goes on unwatched). */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** The search was stopped (Stop, or sign-out: relay calls halted, or the state reset since it started). */
function stopped(gen: number, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || relayCallsHalted() || gen !== generation
}

const unavailable = () => new SearchToolError('upstream_error', SEARCH_MESSAGES.unavailable)

async function refusalError(response: Response, resent = false): Promise<SearchToolError> {
  const body = (await readBounded(response, MAX_REFUSAL_BYTES).catch(() => null)) ?? new Uint8Array(0)
  const { kind, message } = describeRefusal(readRefusal(response.status, body, response.headers.get('Retry-After')), resent)
  return new SearchToolError(kind, message)
}

/** The `endpoint_id` a listing names (a first look: `parseVmListing` then reads it strictly for that id). */
function namedEndpoint(bytes: Uint8Array): string | null {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as { endpoint_id?: unknown }
    return value && typeof value === 'object' && typeof value.endpoint_id === 'string' ? value.endpoint_id : null
  } catch {
    return null
  }
}

async function fetchListing(signal?: AbortSignal): Promise<Listing> {
  let response: Response
  try {
    response = await auth.authFetch(SEARCH_INSTANCES, { cache: 'no-store', signal })
  } catch (error) {
    if (isAbort(error, signal)) throw abortError(signal)
    throw unavailable()
  }
  if (!response.ok) throw await refusalError(response)
  const bytes = await readBounded(response, MAX_LISTING_BYTES).catch(() => null)
  if (!bytes) throw unavailable()
  // The endpoint it names must be a pinned one; then the strict reader checks the listing for that id.
  const named = namedEndpoint(bytes)
  if (named === null || !SEARCH_PINS.endpointIds.includes(named)) throw unavailable()
  let parsed: VmListing
  try {
    parsed = parseVmListing(bytes, named)
  } catch {
    throw unavailable()
  }
  // The search route must be declared, and not as a stream (the SDK's route check).
  const route = parsed.routes.find((item) => item.path === SEARCH_PATH)
  if (!route || route.stream) throw unavailable()
  return {
    bytes,
    parsed,
    usableUntil: clock() + parsed.nonceExpiresIn * 1000 - LISTING_MARGIN_MS,
    nonces: new Map(parsed.instances.map((instance) => [instance.instanceId, [...instance.nonces]])),
  }
}

async function currentListing(gen: number, signal?: AbortSignal, fresh = false): Promise<Listing> {
  if (gen !== generation) throw abortError(signal)
  if (!fresh && listing && clock() < listing.usableUntil) return listing
  const fetched = await fetchListing(signal)
  // Signed out meanwhile: the listing belongs to the ended session.
  if (gen !== generation) throw abortError(signal)
  listing = fetched
  return fetched
}

function takeNonce(from: Listing, instanceId: string): string | null {
  if (clock() >= from.usableUntil) return null
  return from.nonces.get(instanceId)?.shift() ?? null
}

/** A cached verdict for the instance's listed key that may still be encrypted to. */
function freshVerdict(instance: ListedVm): SearchVerdict | null {
  const verdict = verdicts.get(keyOf(instance.instanceId, instance.e2ePubkey))
  if (!verdict || !verdict.verified || verdict.e2ePubkey !== instance.e2ePubkey || verdict.validUntil === null || clock() >= verdict.validUntil) return null
  return verdict
}

/** Verify one listed instance in the attestation worker (a decided refusal is remembered for a minute). */
async function verify(gen: number, from: Listing, instance: ListedVm, signal: AbortSignal | undefined, chatId: string | null): Promise<SearchVerdict> {
  const key = keyOf(instance.instanceId, instance.e2ePubkey)
  const verdict = await untilAborted(
    verifySearchInstance({
      listing: from.bytes,
      endpointId: from.parsed.endpointId,
      instanceId: instance.instanceId,
      origin: typeof location !== 'undefined' ? location.origin : '',
    }),
    signal,
  )
  if (gen !== generation) throw abortError(signal)
  // Only a pass on the key the page will seal to counts.
  if (verdict.verified && verdict.e2ePubkey === instance.e2ePubkey && verdict.validUntil !== null && verdict.validUntil > clock()) {
    verdicts.set(key, verdict)
    refusedUntil.delete(key)
    return verdict
  }
  verdicts.delete(key)
  if (!NO_VERDICT.has(verdict.code)) {
    refusedUntil.set(key, clock() + REFUSAL_TTL_MS)
    // A VM that did not verify: the drawer shows it until a search goes to one that does.
    noteSearchVerdict({ ...verdict, verified: false }, chatId)
  }
  return { ...verdict, verified: false }
}

/** A listed instance with a verified key: the last one used if it still is, else any cached, else verified now. */
async function target(gen: number, from: Listing, signal: AbortSignal | undefined, chatId: string | null): Promise<{ instance: ListedVm; verdict: SearchVerdict }> {
  const listed = [...from.parsed.instances].sort((a, b) => Number(b.instanceId === preferred) - Number(a.instanceId === preferred))
  for (const instance of listed) {
    const verdict = freshVerdict(instance)
    if (verdict) return { instance, verdict }
  }
  let decided = false
  let tried = 0
  for (const instance of listed) {
    const key = keyOf(instance.instanceId, instance.e2ePubkey)
    if ((refusedUntil.get(key) ?? 0) > clock()) {
      decided = true
      continue
    }
    if (tried >= MAX_VERIFICATIONS) break
    tried += 1
    const verdict = await verify(gen, from, instance, signal, chatId)
    if (verdict.verified) return { instance, verdict }
    // The relay refused the evidence for a limit: another instance's evidence would be refused too.
    if (verdict.code === 'too_fast') throw new SearchToolError('rate_limited', SEARCH_MESSAGES.tooFast)
    if (verdict.code === 'busy') throw new SearchToolError('rate_limited', SEARCH_MESSAGES.busy)
    if (!NO_VERDICT.has(verdict.code)) decided = true
  }
  // Nothing is sealed or sent to an instance that did not verify.
  throw decided ? new SearchToolError('e2e_unavailable', SEARCH_MESSAGES.unverified) : unavailable()
}

/** What a reply records about the search VM its turn used (null without a matched document: never for a pass). */
export function searchRecordOf(verdict: SearchVerdict): SearchVmRecord | null {
  const matched = verdict.matched
  if (!verdict.verified || !matched) return null
  return {
    endpoint_id: verdict.endpointId,
    instance_id: verdict.instanceId,
    verified_at: new Date(verdict.verifiedAt).toISOString(),
    document_sha256: matched.documentSha256,
    entry_index: matched.entryIndex,
    machine_type: matched.machineType,
    image_sha256: matched.imageSha256,
    ...(verdict.measurementKeySha256 ? { measurement_key_sha256: verdict.measurementKeySha256 } : {}),
    ...(verdict.mrtd ? { mrtd: verdict.mrtd } : {}),
    ...(verdict.rtmr0 ? { rtmr0: verdict.rtmr0 } : {}),
    ...(verdict.tcbStatus ? { tcb: verdict.tcbStatus } : {}),
    verifier: verdict.verifier.slice(0, 200),
  }
}

/** The query as the adapter takes it: trimmed, 1 to 500 characters (longer ones are cut). */
export function searchQuery(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  return [...text].slice(0, MAX_QUERY_CHARS).join('').trim()
}

// Control characters and line/paragraph separators become spaces; format characters (bidirectional and zero-width
// marks, U+061C, U+FEFF, tag characters), lone surrogates, variation selectors, the Hangul fillers, the blank braille
// pattern and the combining grapheme joiner are removed.
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu
const HIDDEN = /[\p{Cf}\p{Cs}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{115F}\u{1160}\u{3164}\u{2800}\u{034F}]/gu

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return [...value.replace(HIDDEN, '').replace(BREAKS, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('')
}

function webUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) return null
  return url.href
}

/** The adapter's answer `{results: [{url, title, snippet, engine}], suggestions: [string]}`, read as untrusted text. */
export function parseSearchAnswer(body: Uint8Array): { results: SearchResult[]; suggestions: string[] } {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    throw new SearchToolError('tool_failed', SEARCH_MESSAGES.failed)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray((value as { results?: unknown }).results)) {
    throw new SearchToolError('tool_failed', SEARCH_MESSAGES.failed)
  }
  const results: SearchResult[] = []
  const seen = new Set<string>()
  for (const raw of (value as { results: unknown[] }).results) {
    if (results.length >= MAX_RESULTS) break
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const url = webUrl(item.url)
    if (!url || seen.has(url)) continue
    seen.add(url)
    results.push({ url, title: text(item.title, MAX_TITLE_CHARS) || url.slice(0, MAX_TITLE_CHARS), snippet: text(item.snippet, MAX_SNIPPET_CHARS), engine: text(item.engine, MAX_ENGINE_CHARS) })
  }
  const rawSuggestions = (value as { suggestions?: unknown }).suggestions
  const suggestions = Array.isArray(rawSuggestions)
    ? rawSuggestions.map((item) => text(item, MAX_TITLE_CHARS)).filter(Boolean).slice(0, MAX_SUGGESTIONS)
    : []
  return { results, suggestions }
}

/**
 * Run one web search. Resolves with the results; rejects with SearchToolError (a fixed sentence), or an AbortError
 * when `signal` fires (the fetch is aborted) or sign-out stops it.
 */
export async function searchWeb(params: { query: string; signal?: AbortSignal; chatId?: string | null }): Promise<SearchAnswer> {
  const signal = params.signal
  const gen = generation
  if (stopped(gen, signal)) throw abortError(signal)
  if (!searchPinned()) throw new SearchToolError('model_unavailable', SEARCH_MESSAGES.off)
  const query = searchQuery(params.query)
  if (!query) throw new SearchToolError('tool_failed', SEARCH_MESSAGES.empty)

  let from = await currentListing(gen, signal)
  const chatId = params.chatId ?? null
  const { instance, verdict } = await target(gen, from, signal, chatId)
  let nonce = takeNonce(from, instance.instanceId)
  if (nonce === null) {
    // Verification used up the listing's time or its nonces: list again; the instance must still have its key.
    from = await currentListing(gen, signal, true)
    const again = from.parsed.instances.find((item) => item.instanceId === instance.instanceId)
    nonce = again && again.e2ePubkey === verdict.e2ePubkey ? takeNonce(from, instance.instanceId) : null
    if (nonce === null) throw unavailable()
  }
  // Right before sealing: the key is the one the verdict names, and the verdict still holds.
  if (verdict.e2ePubkey !== instance.e2ePubkey || verdict.validUntil === null || clock() >= verdict.validUntil) throw unavailable()
  if (stopped(gen, signal)) throw abortError(signal)

  const sealed = await sealV2Request(
    instance.e2ePubkey,
    { endpointId: from.parsed.endpointId, instanceId: instance.instanceId, path: SEARCH_PATH, stream: false },
    { query, max_results: SEARCH_MAX_RESULTS },
  )
  const transport = new AbortController()
  const stop = () => transport.abort(abortError(signal))
  signal?.addEventListener('abort', stop, { once: true })
  // Stopped while the query was being sealed: the listener above came too late for it, and nothing is sent.
  if (signal?.aborted) stop()
  // Sign-out stops a running search like the model calls (its cancel goes nowhere: a search has no server-side run).
  const tracked = trackRelayCall(crypto.randomUUID(), stop)
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (transport.signal.aborted || stopped(gen, signal)) throw abortError(signal)
      let response: Response
      try {
        response = await auth.authFetch(SEARCH_E2E, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Instance-Id': instance.instanceId,
            'X-E2E-Nonce': nonce!,
            'X-E2E-Path': SEARCH_PATH,
          },
          body: sealed.blob as BodyInit,
          signal: transport.signal,
        })
      } catch (error) {
        if (isAbort(error, transport.signal)) throw abortError(signal)
        throw unavailable()
      }
      const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (contentType === 'application/octet-stream') {
        // The VM's sealed answer: its status is the sealed one, and the relay must have presented exactly that.
        let blob: Uint8Array | null
        try {
          blob = await readBounded(response, MAX_ANSWER_BYTES)
        } catch (error) {
          if (isAbort(error, transport.signal)) throw abortError(signal)
          throw unavailable()
        }
        if (!blob) throw new SearchToolError('tool_failed', SEARCH_MESSAGES.failed)
        let opened: { status: number; body: Uint8Array }
        try {
          opened = await sealed.secret.openAnswer(blob, response.status, MAX_ANSWER_PLAINTEXT)
        } catch (error) {
          if (error instanceof V2AnswerError || (error instanceof Error && error.name === 'TooLargeError')) {
            throw new SearchToolError('tool_failed', SEARCH_MESSAGES.undecryptable)
          }
          throw error
        }
        if (opened.status < 200 || opened.status >= 300) {
          const { kind, message } = describeSealedStatus(opened.status)
          throw new SearchToolError(kind, message)
        }
        const answer = parseSearchAnswer(opened.body)
        if (gen === generation) {
          preferred = instance.instanceId
          noteSearchVerdict(verdict, chatId)
        }
        return { query, ...answer, instanceId: instance.instanceId, verdict }
      }
      // Unsealed: a refusal of the relay, the validator or the gate. Never a result.
      const body = (await readBounded(response, MAX_REFUSAL_BYTES).catch(() => null)) ?? new Uint8Array(0)
      if (transport.signal.aborted || stopped(gen, signal)) throw abortError(signal)
      const refusal = readRefusal(response.status, body, response.headers.get('Retry-After'))
      if (attempt === 0 && resendAfter(refusal)) {
        // The same blob to the same instance with a fresh nonce (it may have run: it is never re-sealed elsewhere).
        let again: ListedVm | undefined
        try {
          from = await currentListing(gen, transport.signal, true)
          again = from.parsed.instances.find((item) => item.instanceId === instance.instanceId)
        } catch (error) {
          if (isAbort(error, transport.signal) || stopped(gen, signal)) throw abortError(signal)
          throw new SearchToolError('upstream_error', SEARCH_MESSAGES.ranOnce)
        }
        const fresh = again && again.e2ePubkey === verdict.e2ePubkey ? takeNonce(from, instance.instanceId) : null
        if (fresh === null) throw new SearchToolError('upstream_error', SEARCH_MESSAGES.ranOnce)
        nonce = fresh
        continue
      }
      if (gen === generation && (refusal.code === 'vm_key_changed' || refusal.code === 'vm_attest_invalid' || refusal.code === 'endpoint_instance_not_found')) {
        // The instance is not the one verified any more: the next search lists and verifies again.
        verdicts.delete(keyOf(instance.instanceId, instance.e2ePubkey))
        listing = null
        if (preferred === instance.instanceId) preferred = null
      }
      if (response.status >= 200 && response.status < 300) throw new SearchToolError('tool_failed', SEARCH_MESSAGES.undecryptable)
      const { kind, message } = describeRefusal(refusal, attempt === 1)
      throw new SearchToolError(kind, message)
    }
    throw unavailable()
  } finally {
    signal?.removeEventListener('abort', stop)
    sealed.secret.wipe()
    tracked.finished()
  }
}
