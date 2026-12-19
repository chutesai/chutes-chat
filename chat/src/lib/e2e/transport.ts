/**
 * One end-to-end encrypted call to a TEE instance through our relay (`POST /api/chat/e2e/invoke`):
 *
 * 1. a verified instance and one of its nonces (instances.ts);
 * 2. the body sealed to that instance's verified key with a fresh response key pair (v1.ts);
 * 3. `POST /api/chat/e2e/invoke` with the blob and the routing headers; our backend adds the user's Chutes token and
 *    relays the bytes untouched;
 * 4. the answer opened with the response key: one sealed blob, or a stream read by the stream reader (v1-stream.ts).
 *
 * Failover: on a refused nonce (fresh listing), an instance at capacity, gone, failing the key exchange or unreachable
 * before any byte, the body is sealed again to another verified instance with a fresh nonce; at most 3 attempts, and
 * never once a sealed byte has arrived. The relay's refusals are fixed codes (never upstream text); a sealed error
 * detail is opened under the response key, so its text is the instance's own.
 *
 * Stop: the caller's signal aborts the fetch and sends `POST /messages/cancel {request_id}` (behind Cloud Run the
 * abort alone never reaches the backend), which closes the upstream from any instance.
 */

import { auth } from '../auth'
import { E2E_INVOKE } from '../api-paths'
import { relayCallsHalted, trackRelayCall, type GenerationErrorKind } from '../api'
import { b64decode } from './bytes'
import type { InstanceVerdict } from './attest-types'
import { acquire, dropListing, E2EUnavailable, release, type Acquired } from './instances'
import { E2EOpenError, MIN_BLOB_BYTES, openResponse, sealRequest, type ResponseKey } from './v1'
import { readV1Stream, StreamFailure, type StreamStats } from './v1-stream'

export const MAX_ATTEMPTS = 3
/** The relay's largest non-stream answer (Cloud Run's response cap, less headroom). */
const MAX_ANSWER_BYTES = 31 * 1024 * 1024
/** The relay's body limit. */
export const MAX_REQUEST_BYTES = 30 * 1024 * 1024

export type E2EPath = '/v1/chat/completions' | '/generate' | '/edit'

export type E2EErrorKind =
  | GenerationErrorKind
  | 'e2e_stream_corrupt'
  | 'stream_incomplete'
  | 'e2e_unavailable'
  | 'aborted'
  | 'request_too_large'

/** A failed E2E call. `message` is a sentence for the user (our own, or the instance's sealed one). */
export class E2ECallError extends Error {
  constructor(readonly kind: E2EErrorKind, message: string, readonly status?: number) {
    super(message)
    this.name = 'E2ECallError'
  }
}

export interface E2ECall {
  chuteId: string
  /** For messages ("No private instance of M …"). */
  modelName: string
  chatId?: string | null
  path: E2EPath
  body: Record<string, unknown>
  stream: boolean
  /** Stream: each decrypted event with choices (usage removed), in order. */
  onEvent?: (event: Record<string, unknown>) => void
  /** The request's `n`. */
  choices?: number
  /** The instance the call went to, once its first sealed byte arrived (stream) or its answer opened. */
  onInstance?: (verdict: InstanceVerdict) => void
  signal?: AbortSignal
}

export interface E2EResult {
  verdict: InstanceVerdict
  /** Non-stream: the opened body (JSON for LLM cords, image bytes or JSON for image cords). */
  body?: Uint8Array
  /** Stream: counts, and the last sealed usage. */
  stats?: StreamStats
}

const FAILOVER_CODES = new Set(['instance_gone', 'instance_capacity', 'instance_key_exchange', 'upstream_unreachable'])

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason instanceof Error || signal?.reason instanceof DOMException ? signal.reason : new DOMException('The call was stopped.', 'AbortError')
}

interface Refusal {
  status: number
  code: string | null
  blob: string | null
}

async function refusalOf(response: Response): Promise<Refusal> {
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  const detail = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined
  if (detail && typeof detail === 'object') {
    const record = detail as { code?: unknown; blob?: unknown }
    return { status: response.status, code: typeof record.code === 'string' ? record.code : null, blob: typeof record.blob === 'string' ? record.blob : null }
  }
  return { status: response.status, code: null, blob: null }
}

/** The instance's message from a sealed error detail, or null when it doesn't open under this request's key. */
async function sealedMessage(blob: string, responseKey: ResponseKey): Promise<string | null> {
  try {
    const bytes = b64decode(blob)
    if (bytes.length < MIN_BLOB_BYTES) return null
    const opened = new TextDecoder().decode(await openResponse(bytes, responseKey, 64 * 1024))
    try {
      const value = JSON.parse(opened) as { detail?: unknown; error?: unknown; message?: unknown }
      const text = typeof value.detail === 'string' ? value.detail : typeof value.message === 'string' ? value.message : typeof value.error === 'string' ? value.error : opened
      return text.slice(0, 500)
    } catch {
      return opened.slice(0, 500)
    }
  } catch {
    return null
  }
}

function sentenceFor(status: number, code: string | null): { kind: E2EErrorKind; message: string } {
  switch (code) {
    case 'chutes_balance':
      return { kind: 'chutes_balance', message: '' }
    case 'chutes_auth':
      return { kind: 'chutes_auth', message: '' }
    case 'chutes_billing_required':
      return { kind: 'chutes_billing_required', message: '' }
    case 'chutes_unavailable':
      return { kind: 'upstream_error', message: "Chutes couldn't confirm your account just now. Try again in a moment." }
    case 'too_many_in_flight':
      return { kind: 'rate_limited', message: 'Too many replies are running at once. Wait for one to finish, then try again.' }
    case 'rate_limited':
      return { kind: 'rate_limited', message: 'Too many requests right now. Please wait a moment and try again.' }
    case 'chute_disabled':
      return { kind: 'model_unavailable', message: 'No private instance of this model is available right now. Try again later, or pick another model.' }
    case 'chute_not_allowed':
      return { kind: 'model_not_found', message: "This model can't run end-to-end encrypted. Pick another model." }
    case 'request_id_in_use':
      return { kind: 'upstream_error', message: 'The request could not be sent. Try again.' }
  }
  if (status === 413) return { kind: 'request_too_large', message: 'This request is too large to send (the limit is 30 MB). Remove some attachments and try again.' }
  if (status === 400 || code === 'bad_request' || code === 'invalid_request') return { kind: 'bad_request', message: 'The model rejected the request.' }
  if (status === 429) return { kind: 'rate_limited', message: '' }
  return { kind: 'upstream_error', message: '' }
}

/** How often a stopped call repeats its cancel while it hasn't ended, and how long it is kept open for it. */
const CANCEL_REPEAT_MS = 2_000
const CANCEL_WAIT_MS = 30_000

/** The call was stopped: by the caller's signal, or by sign-out (lib/api.ts cancelRunningCalls). Never failed over. */
class Stopped extends Error {}

/**
 * Run one E2E call. Resolves with the instance's verdict and the opened answer; rejects with E2ECallError (or
 * E2EUnavailable from instances.ts: nothing was sent), or an AbortError when stopped.
 */
export async function e2eCall(call: E2ECall): Promise<E2EResult> {
  const exclude = new Set<string>()
  let lastFailure: E2ECallError | null = null
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (call.signal?.aborted || relayCallsHalted()) throw abortError(call.signal)
    let acquired: Acquired
    try {
      acquired = await acquire(call.chuteId, { chatId: call.chatId, exclude, signal: call.signal, modelName: call.modelName })
    } catch (error) {
      if (call.signal?.aborted) throw abortError(call.signal)
      // Instances excluded by failover and none left: the model is busy, not unverifiable.
      if (error instanceof E2EUnavailable && lastFailure && exclude.size > 0) throw lastFailure
      throw error
    }
    // Stopped (or signing out) while the instance was being verified: nothing is sealed or sent.
    if (call.signal?.aborted || relayCallsHalted()) throw abortError(call.signal)
    let outcome: Attempt
    try {
      outcome = await attemptOnce(call, acquired)
    } catch (error) {
      if (error instanceof Stopped) throw abortError(call.signal)
      throw error
    }
    if (outcome.ok) return outcome.result
    lastFailure = outcome.error
    if (outcome.retry === 'relist') {
      dropListing(call.chuteId)
    } else if (outcome.retry === 'other') {
      release(call.chuteId, acquired.entry.instanceId)
      exclude.add(acquired.entry.instanceId)
    } else {
      throw outcome.error
    }
  }
  throw lastFailure ?? new E2ECallError('upstream_error', `${call.modelName} is busy right now. Try again in a moment.`)
}

type Attempt =
  | { ok: true; result: E2EResult }
  | { ok: false; error: E2ECallError; retry: 'relist' | 'other' | null }

async function attemptOnce(call: E2ECall, acquired: Acquired): Promise<Attempt> {
  if (call.signal?.aborted) throw new Stopped()
  const { blob, responseKey } = await sealRequest(acquired.entry.e2ePubkey, call.body)
  if (blob.length > MAX_REQUEST_BYTES) {
    responseKey.wipe()
    return { ok: false, retry: null, error: new E2ECallError('request_too_large', 'This request is too large to send (the limit is 30 MB). Remove some attachments and try again.', 413) }
  }
  const requestId = crypto.randomUUID()
  const transport = new AbortController()
  // Stop (the caller's signal, or sign-out): the page stops waiting at once, and the call is cancelled on the server by
  // its request id, repeated every CANCEL_REPEAT_MS until the relay ends it (a cancel that lands before the backend
  // registered the call finds nothing; behind Cloud Run the aborted fetch alone never reaches the backend). The fetch
  // is kept open for that, at most CANCEL_WAIT_MS.
  let stopped = false
  let settled = false
  let repeat: ReturnType<typeof setTimeout> | undefined
  let giveUp: ReturnType<typeof setTimeout> | undefined
  let rejectStopped!: (error: unknown) => void
  const stoppedHere = new Promise<never>((_, reject) => { rejectStopped = reject })
  stoppedHere.catch(() => {})
  let tracked: ReturnType<typeof trackRelayCall> | null = null
  const cancelLoop = () => {
    if (settled) return
    tracked?.sendCancel()
    repeat = setTimeout(cancelLoop, CANCEL_REPEAT_MS)
  }
  const stop = () => {
    if (stopped || settled) return
    stopped = true
    rejectStopped(new Stopped())
    cancelLoop()
    giveUp = setTimeout(() => transport.abort(), CANCEL_WAIT_MS)
  }
  /**
   * The call ended early (a transport error, a broken stream) while the upstream may still run: cancel it now and again
   * after 2 and 6 s (a cancel that lands before the backend registered the call finds nothing), before another instance
   * may get the call.
   */
  const cancelUpstream = () => {
    if (stopped) return
    tracked?.sendCancel()
    for (const delay of [2_000, 6_000]) setTimeout(() => tracked?.sendCancel(), delay)
  }
  tracked = trackRelayCall(requestId, stop)
  call.signal?.addEventListener('abort', stop, { once: true })
  if (call.signal?.aborted) stop()
  const work = async (): Promise<Attempt> => {
    // Stopped while the request was being sealed, or sign-out began: nothing is sent.
    if (stopped || relayCallsHalted()) throw new Stopped()
    let response: Response
    try {
      response = await auth.authFetch(E2E_INVOKE, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Chute-Id': call.chuteId,
          'X-Instance-Id': acquired.entry.instanceId,
          'X-E2E-Nonce': acquired.nonce,
          'X-E2E-Stream': call.stream ? 'true' : 'false',
          'X-E2E-Path': call.path,
          'X-Chat-Request-Id': requestId,
        },
        body: blob as BodyInit,
        signal: transport.signal,
      })
    } catch {
      if (stopped) throw new Stopped()
      // The request may still have reached the backend: cancel it before another instance gets the call.
      cancelUpstream()
      return { ok: false, retry: 'other', error: new E2ECallError('upstream_error', `The connection to ${call.modelName} failed. Try again.`) }
    }
    tracked?.registered()
    if (!response.ok) {
      if (response.status === 499) throw new Stopped()
      const refusal = await refusalOf(response)
      if (refusal.code === 'nonce_invalid') {
        return { ok: false, retry: 'relist', error: new E2ECallError('upstream_error', `${call.modelName} refused the request. Try again.`, refusal.status) }
      }
      if (refusal.code && FAILOVER_CODES.has(refusal.code)) {
        const busy = refusal.code === 'instance_capacity'
        return {
          ok: false,
          retry: 'other',
          error: new E2ECallError(busy ? 'rate_limited' : 'model_unavailable', busy ? `${call.modelName} is busy right now. Try again in a moment.` : `${call.modelName}'s instance went away. Try again.`, refusal.status),
        }
      }
      if (refusal.code === 'sealed' && refusal.blob) {
        const message = await sealedMessage(refusal.blob, responseKey)
        const fixed = sentenceFor(refusal.status, null)
        const contextTooLong = message !== null && /context length|maximum context|too long|max_tokens/i.test(message)
        return { ok: false, retry: null, error: new E2ECallError(contextTooLong ? 'context_too_long' : fixed.kind, message ?? fixed.message, refusal.status) }
      }
      const { kind, message } = sentenceFor(refusal.status, refusal.code)
      return { ok: false, retry: null, error: new E2ECallError(kind, message, refusal.status) }
    }

    if (!call.stream) {
      const buffer = new Uint8Array(await response.arrayBuffer())
      if (stopped) throw new Stopped()
      if (buffer.length > MAX_ANSWER_BYTES) return { ok: false, retry: null, error: new E2ECallError('upstream_error', 'The answer is too large.') }
      let body: Uint8Array
      try {
        body = await openResponse(buffer, responseKey)
      } catch (error) {
        const message = error instanceof E2EOpenError ? "The reply couldn't be decrypted and was discarded." : 'The answer could not be read.'
        return { ok: false, retry: null, error: new E2ECallError('e2e_stream_corrupt', message) }
      }
      call.onInstance?.(acquired.verdict)
      return { ok: true, result: { verdict: acquired.verdict, body } }
    }

    if (!response.body) {
      cancelUpstream()
      return { ok: false, retry: null, error: new E2ECallError('upstream_error', 'No response body.') }
    }
    let announced = false
    try {
      const stats = await readV1Stream(response.body, {
        responseKey,
        choices: call.choices,
        signal: transport.signal,
        onEvent: (event) => {
          if (stopped) return
          if (!announced) {
            announced = true
            call.onInstance?.(acquired.verdict)
          }
          call.onEvent?.(event)
        },
      })
      if (stopped) throw new Stopped()
      if (!announced) call.onInstance?.(acquired.verdict)
      return { ok: true, result: { verdict: acquired.verdict, stats } }
    } catch (error) {
      if (stopped) throw new Stopped()
      if (error instanceof StreamFailure) {
        // The reader gave up on the stream: the instance may still be generating (and billing).
        cancelUpstream()
        const message = error.kind === 'e2e_stream_corrupt' ? "The reply couldn't be decrypted and was discarded." : 'Connection lost before response completed'
        return { ok: false, retry: null, error: new E2ECallError(error.kind, message) }
      }
      cancelUpstream()
      throw error
    }
  }
  const running = work()
  void running.then(
    () => {},
    () => {},
  ).finally(() => {
    // The fetch (and its stream) are over: stop repeating the cancel, and let go of the response key.
    settled = true
    clearTimeout(repeat)
    clearTimeout(giveUp)
    responseKey.wipe()
    tracked?.finished()
  })
  try {
    return await Promise.race([running, stoppedHere])
  } finally {
    call.signal?.removeEventListener('abort', stop)
  }
}
