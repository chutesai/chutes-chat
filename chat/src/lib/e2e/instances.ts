/**
 * Instances, nonces, verdicts, affinity and failover.
 *
 * - Listing: `GET /api/chat/e2e/instances/{chute}` relays Chutes' `/e2e/instances` (at most 5 random instances, each
 *   with its ML-KEM key, `config_id`, `version` and 10 single-use nonces that live 60 s). A listing older than 50 s,
 *   or one without a nonce left for the chosen instance, is fetched again.
 * - Verdicts: per (chute, instance, key, config, version), from the attestation worker. A pass lasts until its
 *   `validUntil`; a refusal is remembered for 60 s. A new key for the same instance is verified afresh. The key a
 *   request is sealed to is always the key its verdict names (`acquire` re-checks right before handing it out).
 * - Choice per (chat, chute): the instance this chat used last if it is listed and verified (the instance's prefix
 *   cache), else a verified listed one (the strong level first; the others are verified meanwhile), else the listed
 *   ones are verified in parallel and one that passes is taken. None: list once more (another random sample), then
 *   fail closed.
 * - Failover (transport.ts): an instance at capacity, gone, failing the key exchange or unreachable before any byte
 *   arrives is released (not preferred again for a while), and the call is sealed again to another verified instance
 *   with a fresh nonce; a refused nonce drops the listing.
 *
 * Nothing here ever falls back to plaintext: no verified instance is an E2EUnavailable error.
 */

import { auth } from '../auth'
import { e2eInstancesPath } from '../api-paths'
import { verifyListedInstances } from './attest-client'
import type { InstanceVerdict, ListedInstance } from './attest-types'

const LISTING_MAX_AGE_MS = 50_000
const REFUSAL_TTL_MS = 60_000
const RELEASE_TTL_MS = 60_000
const AFFINITY_PER_CHUTE = 4
const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const NONCE = /^[A-Za-z0-9_.-]{8,128}$/

export type UnavailableReason =
  /** Chutes lists no E2E instance of the model (or it is disabled). */
  | 'no_instances'
  /** Every listed instance failed verification. */
  | 'refused'
  /** No verdict could be reached (evidence, collateral, NRAS or the measurement list missing). */
  | 'no_verdict'
  /** The bundle names no chute for this model. */
  | 'not_e2e'
  /** No verdict, and this device's clock is off by more than a minute from the relay's. */
  | 'clock_skew'

/** No verified instance: nothing was sent. */
export class E2EUnavailable extends Error {
  constructor(readonly reason: UnavailableReason, message: string, readonly detail?: string) {
    super(message)
    this.name = 'E2EUnavailable'
  }
}

/** The relay refused the listing for the user's account (billing kinds the chat already shows). */
export class E2EAccountError extends Error {
  constructor(readonly kind: 'chutes_billing_required' | 'chutes_auth' | 'chutes_balance' | 'rate_limited' | 'upstream_error', message: string, readonly status: number) {
    super(message)
    this.name = 'E2EAccountError'
  }
}

export interface ListedEntry extends ListedInstance {
  nonces: string[]
}

interface Listing {
  fetchedAt: number
  entries: ListedEntry[]
}

export interface Acquired {
  chuteId: string
  entry: ListedEntry
  nonce: string
  verdict: InstanceVerdict
}

const verdictKey = (chuteId: string, i: ListedInstance) => JSON.stringify([chuteId, i.instanceId, i.e2ePubkey, i.configId, i.version])

interface ChuteState {
  listing: Listing | null
  listingRequest: Promise<Listing> | null
  released: Map<string, number>
}

const chutes = new Map<string, ChuteState>()
const verdicts = new Map<string, InstanceVerdict>()
const refusals = new Map<string, { verdict: InstanceVerdict; until: number }>()
const verifying = new Map<string, Promise<InstanceVerdict>>()
/** The last "no verdict" answer per key (its reason goes into the unavailable message's detail). */
const lastNoVerdict = new Map<string, InstanceVerdict>()
/** chat id + chute → recent instance ids, most recent first. */
const affinity = new Map<string, string[]>()

let clock: () => number = () => Date.now()

/** Verdict and listing changes, for the UI (useSyncExternalStore). */
const changeListeners = new Set<() => void>()
let changes = 0

export function instancesVersion(): number {
  return changes
}

export function onInstancesChange(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

function changed(): void {
  changes += 1
  for (const listener of changeListeners) listener()
}

/** Tests: a fixed clock. */
export function _setClockForTests(now: (() => number) | null): void {
  clock = now ?? (() => Date.now())
}

/** Forget everything (sign-out, tests). */
export function resetInstances(): void {
  clockSkewMs = 0
  chutes.clear()
  verdicts.clear()
  refusals.clear()
  verifying.clear()
  lastNoVerdict.clear()
  affinity.clear()
  changed()
}

auth.onAuthCleared(resetInstances)

function stateOf(chuteId: string): ChuteState {
  let state = chutes.get(chuteId)
  if (!state) {
    state = { listing: null, listingRequest: null, released: new Map() }
    chutes.set(chuteId, state)
  }
  return state
}

function parseListing(value: unknown): ListedEntry[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { instances?: unknown }).instances)) throw new Error('the listing is malformed')
  const entries: ListedEntry[] = []
  for (const raw of (value as { instances: unknown[] }).instances.slice(0, 5)) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (typeof item.instance_id !== 'string' || !ID.test(item.instance_id) || typeof item.e2e_pubkey !== 'string') continue
    const nonces = Array.isArray(item.nonces) ? item.nonces.filter((n): n is string => typeof n === 'string' && NONCE.test(n)) : []
    entries.push({
      instanceId: item.instance_id,
      e2ePubkey: item.e2e_pubkey,
      configId: typeof item.config_id === 'string' ? item.config_id : null,
      version: typeof item.version === 'string' ? item.version : null,
      nonces,
    })
  }
  return entries
}

function detailCode(body: unknown): string | undefined {
  const detail = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined
  return detail && typeof detail === 'object' && typeof (detail as { code?: unknown }).code === 'string' ? (detail as { code: string }).code : undefined
}

/**
 * How far this device's clock is from the relay's (`Date` of the last listing), in ms; positive when the device is
 * behind. Only to explain a verification that could not decide (NVIDIA's tokens and the evidence's bucket are judged on
 * this device's clock, which is never replaced by the server's).
 */
let clockSkewMs = 0
/** Beyond this the checks can fail for the clock alone (NVIDIA's tokens allow about a minute). */
export const CLOCK_SKEW_LIMIT_MS = 60_000

export function deviceClockSkewMs(): number {
  return clockSkewMs
}

function noteServerDate(response: Response, sentAt: number): void {
  const date = Date.parse(response.headers.get('Date') ?? '')
  if (!Number.isFinite(date)) return
  // The Date header has 1 s resolution; the request's own round trip bounds the rest.
  const local = (sentAt + clock()) / 2
  clockSkewMs = date - local
}

/** The sentence for a verification that failed on this device's clock (the verifier's `clock`, or a large skew). */
export function clockSkewMessage(force = false): string | null {
  if (!force && Math.abs(clockSkewMs) <= CLOCK_SKEW_LIMIT_MS) return null
  const minutes = Math.round(Math.abs(clockSkewMs) / 60_000)
  const amount = minutes >= 1 ? ` by about ${minutes} minute${minutes === 1 ? '' : 's'}` : ''
  return `Your device's clock is off${amount}, so the model's attestation can't be checked. Set the clock (automatic time), then try again. Nothing was sent.`
}

async function fetchListing(chuteId: string, modelName: string): Promise<Listing> {
  const sentAt = clock()
  const response = await auth.authFetch(e2eInstancesPath(chuteId), { cache: 'no-store' })
  noteServerDate(response, sentAt)
  if (response.ok) {
    const entries = parseListing(await response.json().catch(() => null))
    if (entries.length === 0) throw new E2EUnavailable('no_instances', `No private instance of ${modelName} is available right now. Nothing was sent.`)
    return { fetchedAt: clock(), entries }
  }
  const code = detailCode(await response.json().catch(() => null))
  if (response.status === 404) {
    throw new E2EUnavailable('no_instances', `No private instance of ${modelName} is available right now. Nothing was sent.`, code)
  }
  if (response.status === 402) {
    throw new E2EAccountError(code === 'chutes_auth' ? 'chutes_auth' : 'chutes_billing_required', '', 402)
  }
  if (response.status === 429) throw new E2EAccountError('rate_limited', '', 429)
  if (response.status === 503 && code === 'chute_disabled') {
    throw new E2EUnavailable('no_instances', `No private instance of ${modelName} is available right now. Nothing was sent.`, code)
  }
  throw new E2EAccountError('upstream_error', '', response.status)
}

/** `promise`, or the signal's abort first (the shared work goes on for the other callers). */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function listing(chuteId: string, modelName: string, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<Listing> {
  const state = stateOf(chuteId)
  if (!options.force && state.listing && clock() - state.listing.fetchedAt < LISTING_MAX_AGE_MS) return state.listing
  // One fetch for every caller; a caller's Stop ends its own wait only.
  if (!state.listingRequest) {
    state.listingRequest = fetchListing(chuteId, modelName)
      .then((fresh) => {
        state.listing = fresh
        return fresh
      })
      .finally(() => {
        state.listingRequest = null
      })
  }
  return untilAborted(state.listingRequest, options.signal)
}

function liveVerdict(chuteId: string, entry: ListedInstance): InstanceVerdict | null {
  const verdict = verdicts.get(verdictKey(chuteId, entry))
  if (!verdict) return null
  if (!verdict.verified || verdict.validUntil === null || verdict.validUntil <= clock() + 5_000) {
    verdicts.delete(verdictKey(chuteId, entry))
    return null
  }
  return verdict
}

function knownRefusal(chuteId: string, entry: ListedInstance): InstanceVerdict | null {
  const refusal = refusals.get(verdictKey(chuteId, entry))
  if (!refusal) return null
  if (refusal.until <= clock()) {
    refusals.delete(verdictKey(chuteId, entry))
    return null
  }
  return refusal.verdict
}

/** Verify the listed entries that have no verdict yet (in parallel, one request per chute), and store the answers. */
async function verify(chuteId: string, entries: ListedEntry[]): Promise<void> {
  const todo = entries.filter((entry) => !liveVerdict(chuteId, entry) && !knownRefusal(chuteId, entry) && !verifying.has(verdictKey(chuteId, entry)))
  const waiting = entries.map((entry) => verifying.get(verdictKey(chuteId, entry))).filter(Boolean)
  if (todo.length > 0) {
    const request = verifyListedInstances({
      chuteId,
      origin: typeof location !== 'undefined' ? location.origin : '',
      instances: todo.map(({ instanceId, e2ePubkey, configId, version }) => ({ instanceId, e2ePubkey, configId, version })),
    })
    for (const entry of todo) {
      const key = verdictKey(chuteId, entry)
      const one = request.then((all) => all.find((v) => v.instanceId === entry.instanceId && v.e2ePubkey === entry.e2ePubkey)!)
      verifying.set(key, one)
      void one.then((verdict) => {
        verifying.delete(key)
        if (!verdict) return
        // On a device that is ahead NVIDIA's token has run out, which the verifier calls a failed GPU check.
        const tokenRanOut = verdict.code === 'gpu' && clockSkewMs < -CLOCK_SKEW_LIMIT_MS
        if (verdict.verified) verdicts.set(key, verdict)
        else if (!tokenRanOut && verdict.code !== 'unavailable' && verdict.code !== 'timeout' && verdict.code !== 'clock') refusals.set(key, { verdict, until: clock() + REFUSAL_TTL_MS })
        else lastNoVerdict.set(key, verdict)
        changed()
      }, () => verifying.delete(key))
    }
    await request
  }
  await Promise.allSettled(waiting)
}

function released(chuteId: string, instanceId: string): boolean {
  const until = stateOf(chuteId).released.get(instanceId)
  return until !== undefined && until > clock()
}

/**
 * `verify` for a call about to be sent. With a verified instance at hand the others are verified behind it: a new one
 * whose evidence isn't in yet can take a while, and the call doesn't wait for it. Nor when the verified one's nonces are
 * used up: `acquire` then lists again.
 */
async function verifyFor(chuteId: string, entries: ListedEntry[], signal?: AbortSignal): Promise<void> {
  const ready = entries.some((entry) => liveVerdict(chuteId, entry) && !released(chuteId, entry.instanceId))
  const verified = verify(chuteId, entries)
  if (!ready) return untilAborted(verified, signal)
  void verified.catch(() => {})
}

function rank(chuteId: string, chatKey: string | null, entries: ListedEntry[]): ListedEntry[] {
  const recent = chatKey ? affinity.get(`${chatKey}|${chuteId}`) ?? [] : []
  const score = (entry: ListedEntry) => {
    const verdict = liveVerdict(chuteId, entry)!
    const recentIndex = recent.indexOf(entry.instanceId)
    return [recentIndex === -1 ? 99 : recentIndex, verdict.level === 'strong' ? 0 : 1, Math.random()]
  }
  return [...entries].sort((a, b) => {
    const sa = score(a)
    const sb = score(b)
    for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return sa[i]! - sb[i]!
    return 0
  })
}

export interface AcquireOptions {
  /** The chat (affinity), or null. */
  chatId?: string | null
  /** Instances not to use for this call (failover). */
  exclude?: ReadonlySet<string>
  signal?: AbortSignal
  /** The model's name for messages. */
  modelName: string
}

/**
 * A verified instance of `chuteId` and one of its nonces, to seal one request to. Throws E2EUnavailable when no
 * listed instance verifies (nothing may be sent), or E2EAccountError when the relay refuses the account.
 */
export async function acquire(chuteId: string, options: AcquireOptions): Promise<Acquired> {
  const exclude = options.exclude ?? new Set<string>()
  const chatKey = options.chatId ?? null
  let relisted = false
  let forceListing = false
  for (let round = 0; round < 3; round += 1) {
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    const listed = await listing(chuteId, options.modelName, { force: forceListing, signal: options.signal })
    forceListing = false
    await verifyFor(chuteId, listed.entries.filter((entry) => !exclude.has(entry.instanceId)), options.signal)
    // Verifying can take longer than a listing's nonces live: take them from a listing that is still fresh (the same
    // one when it is; the verdicts are keyed by instance and key, so they carry over).
    const current = await listing(chuteId, options.modelName, { signal: options.signal })
    if (current !== listed) await verifyFor(chuteId, current.entries.filter((entry) => !exclude.has(entry.instanceId)), options.signal)
    const candidates = current.entries.filter((entry) => !exclude.has(entry.instanceId))
    const usable = candidates.filter((entry) => liveVerdict(chuteId, entry) && entry.nonces.length > 0)
    const preferred = usable.filter((entry) => !released(chuteId, entry.instanceId))
    const pick = rank(chuteId, chatKey, preferred.length ? preferred : usable)[0]
    if (pick) {
      const verdict = liveVerdict(chuteId, pick)
      const nonce = pick.nonces.shift()
      if (verdict && nonce && verdict.e2ePubkey === pick.e2ePubkey) {
        if (chatKey) {
          const key = `${chatKey}|${chuteId}`
          affinity.set(key, [pick.instanceId, ...(affinity.get(key) ?? []).filter((id) => id !== pick.instanceId)].slice(0, AFFINITY_PER_CHUTE))
        }
        return { chuteId, entry: pick, nonce, verdict }
      }
    }
    // Verified instances whose nonces ran out: a fresh listing has new ones.
    const verifiedButSpent = candidates.some((entry) => liveVerdict(chuteId, entry) && entry.nonces.length === 0)
    if (verifiedButSpent) {
      forceListing = true
      continue
    }
    if (relisted) break
    relisted = true
    forceListing = true
  }
  const listed = stateOf(chuteId).listing?.entries.filter((entry) => !exclude.has(entry.instanceId)) ?? []
  const refused = listed.map((entry) => knownRefusal(chuteId, entry)).filter((v): v is InstanceVerdict => v !== null)
  if (listed.length > 0 && refused.length === listed.length) {
    const reasons = [...new Set(refused.map((v) => v.code))].join(', ')
    throw new E2EUnavailable('refused', `${options.modelName}'s instances did not pass verification (${reasons}). Nothing was sent.`, refused[0]?.reason)
  }
  if (listed.length === 0 && exclude.size > 0) {
    throw new E2EUnavailable('no_instances', `${options.modelName} is busy right now. Nothing was sent. Try again in a moment.`)
  }
  const noVerdicts = listed.map((entry) => lastNoVerdict.get(verdictKey(chuteId, entry))).filter((v): v is InstanceVerdict => Boolean(v))
  const noVerdict = noVerdicts[0]
  const skew = clockSkewMessage(noVerdicts.some((v) => v.code === 'clock'))
  if (skew) throw new E2EUnavailable('clock_skew', skew, noVerdict?.reason)
  throw new E2EUnavailable('no_verdict', `Couldn't verify ${options.modelName} right now. Nothing was sent.`, noVerdict?.reason)
}

/** Stop preferring an instance for a while (it was at capacity, gone or refused the call). */
export function release(chuteId: string, instanceId: string): void {
  stateOf(chuteId).released.set(instanceId, clock() + RELEASE_TTL_MS)
}

/** Drop the listing (its nonces were refused): the next acquire lists again. */
export function dropListing(chuteId: string): void {
  stateOf(chuteId).listing = null
}

/** Warm up: list and verify a chute's instances (composer focus), so a send rarely waits on it. Never throws. */
export async function prefetch(chuteId: string, modelName: string): Promise<void> {
  try {
    const current = await listing(chuteId, modelName)
    await verify(chuteId, current.entries)
  } catch {
    // The send itself reports what went wrong.
  }
}

/** The verdict a verified, listed instance has now (the composer's status line), the strongest first. */
export function currentVerdict(chuteId: string): InstanceVerdict | null {
  const entries = stateOf(chuteId).listing?.entries ?? []
  const live = entries.map((entry) => liveVerdict(chuteId, entry)).filter((v): v is InstanceVerdict => v !== null)
  return live.sort((a, b) => (a.level === b.level ? 0 : a.level === 'strong' ? -1 : 1))[0] ?? null
}
