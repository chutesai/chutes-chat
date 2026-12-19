/**
 * Chutes' E2E v2 wire in the browser (chutes-vm-endpoint-gate's wire specification; chutes-vm-sdk's
 * `chutes/entrypoint/cpu_e2e.py` v2 constants and `chutes/endpoint/crypto.py`), what the search VM's gate speaks:
 *
 * - request: (ct, ss) = ML-KEM-768.Encaps(instance key); k = HKDF-SHA256(ss, salt = ct[0:16], info "e2e-req-v2");
 *   blob = ct(1088) ‖ nonce(12) ‖ ChaCha20-Poly1305(k, nonce, gzip(envelope), AAD "chutes-e2e-v2 request"), where the
 *   envelope is the closed object {v: 2, endpoint_id, instance_id, path, stream, nonce (43 base64url characters), ts
 *   (ms), e2e_response_pk, body} and the response key pair is fresh per request;
 * - answer: ct'(1088) ‖ nonce ‖ sealed under info "e2e-resp-v2", AAD "chutes-e2e-v2 answer" ‖ SHA-256(request blob),
 *   plaintext gzip(`{"v":2,"status":S}` ‖ "\n" ‖ body); the status the relay presents must equal the sealed S;
 * - stream: `e2e_init` = ct' (info "e2e-stream-v2"); each `e2e` chunk nonce ‖ sealed under AAD "chutes-e2e-v2 stream"
 *   ‖ SHA-256(request blob), plaintext kind(1) ‖ seq(8, big-endian) ‖ payload: chunk 0 the head (kind 1, the status
 *   header, 2xx and equal to the presented status), then data (kind 2), then exactly one end (kind 3, empty).
 *
 * v1 and v2 differ in their info strings and AAD, so neither opens the other's blobs. The ML-KEM module, HKDF,
 * ChaCha20-Poly1305 and gzip are the v1 client's (lib/e2e). Nothing is sent unsealed, and an answer that does not
 * open as this request's, or whose status the relay changed, is refused.
 */

import { b64decode, b64encode, concat, gunzip, gzip, MAX_PLAINTEXT_BYTES, sha256, utf8 } from '../e2e/bytes'
import { loadMlkem, MLKEM_CIPHERTEXT_BYTES, MLKEM_PUBLIC_KEY_BYTES, mlkemEncaps } from '../e2e/mlkem'
import { decodeInstanceKey, deriveKey, E2EOpenError, MIN_BLOB_BYTES, NONCE_BYTES, open, ResponseKey, seal, TAG_BYTES } from '../e2e/v1'

export const V2 = 2
export const INFO_REQUEST_V2 = 'e2e-req-v2'
export const INFO_RESPONSE_V2 = 'e2e-resp-v2'
export const INFO_STREAM_V2 = 'e2e-stream-v2'
export const AAD_REQUEST_V2 = 'chutes-e2e-v2 request'
export const AAD_ANSWER_V2 = 'chutes-e2e-v2 answer'
export const AAD_STREAM_V2 = 'chutes-e2e-v2 stream'
export const CHUNK_HEAD = 1
export const CHUNK_DATA = 2
export const CHUNK_END = 3
const CHUNK_PREFIX_BYTES = 9
/** The envelope's closed set of fields, in the order the SDK writes them. */
export const ENVELOPE_FIELDS = ['v', 'endpoint_id', 'instance_id', 'path', 'stream', 'nonce', 'ts', 'e2e_response_pk', 'body'] as const
/** The status header is at most this many bytes before its newline (the SDK's `decode_answer`). */
const MAX_STATUS_HEADER_BYTES = 64
/** The gate's SSE lines are at most 1 MiB. */
export const MAX_STREAM_LINE_BYTES = 1024 * 1024
/** Comment lines (`: …`, a relay's keepalives) tolerated in a stream: a base, plus a few per sealed chunk. */
const MAX_COMMENT_LINES = 1024
const COMMENT_LINES_PER_CHUNK = 4
/** No longer between two sealed lines. */
export const STREAM_IDLE_MS = 300_000

const NONCE_TEXT = /^[A-Za-z0-9_-]{43}$/
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
/** Python's `str.isprintable()` refuses Cc, Cf, Cs, Co, Cn, Zl, Zp and every Zs but U+0020. */
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u
/** `{"v":2,"status":S}`, the exact bytes the gate and the SDK write. */
const STATUS_HEADER = /^\{"v":2,"status":([1-5][0-9]{2})\}$/

export interface V2Envelope {
  v: 2
  endpoint_id: string
  instance_id: string
  path: string
  stream: boolean
  nonce: string
  ts: number
  e2e_response_pk: string
  body: Record<string, unknown>
}

/** What a request binds besides its body (the gate refuses a request whose bindings are not its own). */
export interface V2Binding {
  endpointId: string
  instanceId: string
  /** The route path, e.g. `/v1/search`. */
  path: string
  stream: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** The gate's text rule: a string of 1 to 256 code points, each printable in Python's `str.isprintable()` sense. */
export function isEnvelopeText(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const length = [...value].length
  return length >= 1 && length <= 256 && !NOT_PRINTABLE.test(value)
}

/**
 * Whether `value` breaks the closed envelope (the gate's `e2e_v2_malformed`): exactly the nine fields, each of its
 * type (`v` the integer 2; the three texts; `path` starting with `/`; `stream` a boolean; `nonce` 43 base64url
 * characters; `ts` an integer; `e2e_response_pk` canonical base64 of 1184 bytes; `body` an object). `ts` is checked
 * as a JavaScript number: that it was an integer literal on the wire is the reader's to check.
 */
export function envelopeMalformed(value: unknown): boolean {
  if (!isPlainObject(value)) return true
  const keys = Object.keys(value)
  if (keys.length !== ENVELOPE_FIELDS.length || !ENVELOPE_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(value, field))) return true
  if (value.v !== V2 || !isEnvelopeText(value.endpoint_id) || !isEnvelopeText(value.instance_id) || !isEnvelopeText(value.path)) return true
  if (!value.path.startsWith('/') || typeof value.stream !== 'boolean') return true
  if (typeof value.nonce !== 'string' || !NONCE_TEXT.test(value.nonce) || !Number.isSafeInteger(value.ts)) return true
  if (typeof value.e2e_response_pk !== 'string' || !B64.test(value.e2e_response_pk)) return true
  let key: Uint8Array
  try {
    key = b64decode(value.e2e_response_pk)
  } catch {
    return true
  }
  return key.length !== MLKEM_PUBLIC_KEY_BYTES || !isPlainObject(value.body)
}

/** `body.stream`, when present, must be the JSON boolean the envelope binds (absent counts as false). */
export function streamMismatch(envelope: Pick<V2Envelope, 'stream' | 'body'>): boolean {
  if (!Object.prototype.hasOwnProperty.call(envelope.body, 'stream')) return envelope.stream !== false
  return typeof envelope.body.stream !== 'boolean' || envelope.body.stream !== envelope.stream
}

/** JSON values only (no undefined, function, non-finite number or deep nesting): what JSON can't carry is refused. */
function assertJson(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('the request body is nested too deeply')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('the request body has a number JSON cannot carry')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJson(item, depth + 1)
    return
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) assertJson(item, depth + 1)
    return
  }
  throw new Error('the request body is not JSON')
}

/** 32 random bytes as 43 base64url characters (the SDK's `secrets.token_urlsafe(32)`). */
export function freshRequestNonce(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * The envelope for `body` under `binding`, refused here exactly as the gate would refuse it (malformed, or a
 * `body.stream` that is not the bound flag), so a request that can't be admitted is never sealed or sent.
 */
export function buildEnvelope(
  binding: V2Binding,
  body: Record<string, unknown>,
  responsePublicKey: Uint8Array,
  options: { nonce?: string; nowMs?: number } = {},
): V2Envelope {
  if (!isPlainObject(body)) throw new Error('an E2E request body is a JSON object')
  assertJson(body)
  const envelope: V2Envelope = {
    v: V2,
    endpoint_id: binding.endpointId,
    instance_id: binding.instanceId,
    path: binding.path,
    stream: binding.stream,
    nonce: options.nonce ?? freshRequestNonce(),
    ts: Math.floor(options.nowMs ?? Date.now()),
    e2e_response_pk: b64encode(responsePublicKey),
    body,
  }
  if (envelopeMalformed(envelope)) throw new Error('the E2E v2 request names an invalid endpoint, instance, path, nonce, time or key')
  if (streamMismatch(envelope)) throw new Error('the request body says "stream" differently from the route')
  return envelope
}

/** The envelope's bytes: compact JSON in the SDK's field order (`json.dumps(…, separators=(",", ":"))`). */
export function envelopeBytes(envelope: V2Envelope): Uint8Array {
  const ordered: Record<string, unknown> = {}
  for (const field of ENVELOPE_FIELDS) ordered[field] = envelope[field]
  return utf8(JSON.stringify(ordered))
}

/** A refused v2 answer: it does not open as this request's, carries no status, or the relay changed its status. */
export class V2AnswerError extends E2EOpenError {
  constructor(readonly reason: 'undecryptable' | 'not_gzip' | 'no_status' | 'status_mismatch', message: string) {
    super(message)
    this.name = 'V2AnswerError'
  }
}

/** The status of a sealed status header: exactly `{"v":2,"status":S}` with S in 100..599. */
export function parseStatusHeader(bytes: Uint8Array): number {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new V2AnswerError('no_status', 'the sealed answer carries no v2 status')
  }
  const match = STATUS_HEADER.exec(text)
  const status = match ? Number(match[1]) : NaN
  if (!(status >= 100 && status <= 599)) throw new V2AnswerError('no_status', 'the sealed answer carries no v2 status')
  return status
}

/**
 * One request's secret side: the one-time response key its answer is sealed to and the request blob's SHA-256 the
 * answer is bound to. Memory only, one request; `wipe` when the call is over.
 */
export class V2RequestSecret {
  constructor(readonly responseKey: ResponseKey, readonly digest: Uint8Array) {}

  /**
   * `(status, body)` of a sealed answer that the relay presented with HTTP `presentedStatus`. Refuses (V2AnswerError)
   * an answer that does not open under this request's key and binding, carries no status, or was presented with
   * another status than the sealed one.
   */
  async openAnswer(blob: Uint8Array, presentedStatus: number, limit = MAX_PLAINTEXT_BYTES): Promise<{ status: number; body: Uint8Array }> {
    if (blob.length < MIN_BLOB_BYTES) throw new V2AnswerError('undecryptable', "the answer does not decrypt as this request's (too short)")
    let compressed: Uint8Array
    try {
      const key = await this.responseKey.derive(blob.subarray(0, MLKEM_CIPHERTEXT_BYTES), INFO_RESPONSE_V2)
      try {
        compressed = open(key, blob.subarray(MLKEM_CIPHERTEXT_BYTES), concat(utf8(AAD_ANSWER_V2), this.digest))
      } finally {
        key.fill(0)
      }
    } catch {
      throw new V2AnswerError('undecryptable', "the answer does not decrypt as this request's")
    }
    let plain: Uint8Array
    try {
      plain = await gunzip(compressed, limit)
    } catch (error) {
      if (error instanceof Error && error.name === 'TooLargeError') throw error
      throw new V2AnswerError('not_gzip', 'the decrypted answer is not gzip')
    }
    const newline = plain.indexOf(0x0a)
    if (newline < 0 || newline > MAX_STATUS_HEADER_BYTES) throw new V2AnswerError('no_status', 'the sealed answer carries no v2 status')
    const status = parseStatusHeader(plain.subarray(0, newline))
    if (status !== presentedStatus) {
      throw new V2AnswerError('status_mismatch', `the relay presented HTTP ${presentedStatus}; the instance sealed ${status}`)
    }
    return { status, body: plain.slice(newline + 1) }
  }

  /** The stream key from the `e2e_init` value. */
  streamKey(initB64: string): Promise<Uint8Array> {
    let ciphertext: Uint8Array
    try {
      ciphertext = b64decode(initB64)
    } catch {
      throw new E2EOpenError('e2e_init is not base64')
    }
    if (ciphertext.length !== MLKEM_CIPHERTEXT_BYTES) throw new E2EOpenError('e2e_init is not an ML-KEM ciphertext')
    return this.responseKey.derive(ciphertext, INFO_STREAM_V2)
  }

  wipe(): void {
    this.responseKey.wipe()
  }
}

export interface SealedV2Request {
  blob: Uint8Array
  secret: V2RequestSecret
  envelope: V2Envelope
}

/**
 * Seal `body` to the instance's listed key (a key verified first: confidentiality holds only for that) under
 * `binding`, with a fresh nonce, this device's clock and a fresh response key pair. `options` fix the nonce, time and
 * response key for the known-answer tests.
 */
export async function sealV2Request(
  e2ePubkey: string,
  binding: V2Binding,
  body: Record<string, unknown>,
  options: { nonce?: string; nowMs?: number; responseKey?: ResponseKey } = {},
): Promise<SealedV2Request> {
  await loadMlkem()
  const instanceKey = decodeInstanceKey(e2ePubkey)
  const responseKey = options.responseKey ?? new ResponseKey()
  try {
    const envelope = buildEnvelope(binding, body, responseKey.publicKey, options)
    const plaintext = await gzip(envelopeBytes(envelope))
    const { ciphertext, sharedSecret } = mlkemEncaps(instanceKey)
    let key: Uint8Array
    try {
      key = await deriveKey(sharedSecret, ciphertext, INFO_REQUEST_V2)
    } finally {
      sharedSecret.fill(0)
    }
    let blob: Uint8Array
    try {
      blob = concat(ciphertext, seal(key, plaintext, utf8(AAD_REQUEST_V2)))
    } finally {
      key.fill(0)
    }
    return { blob, secret: new V2RequestSecret(responseKey, await sha256(blob)), envelope }
  } catch (error) {
    responseKey.wipe()
    throw error
  }
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

export type V2StreamFailureReason =
  /** A chunk that does not open, a second `e2e_init`, a chunk before it, an unknown chunk kind. */
  | 'undecryptable'
  /** A chunk dropped, repeated or reordered (its sequence number is not the next one). */
  | 'out_of_order'
  /** The head is missing, not 2xx, or its status is not the presented one; a second head; an end with data. */
  | 'head'
  /** A line that is not part of the sealed stream (anything but `e2e_init`/`e2e` events, blank lines and comments). */
  | 'injected'
  /** The stream ended before its sealed end. */
  | 'cut_short'
  /** Anything sealed or injected after the sealed end (the SDK's "continues after its sealed end"). */
  | 'after_end'
  /** A line or the data over its bound. */
  | 'too_large'
  /** No sealed line for STREAM_IDLE_MS. */
  | 'idle'

export class V2StreamFailure extends Error {
  readonly kind: 'e2e_stream_corrupt' | 'stream_incomplete'
  constructor(readonly reason: V2StreamFailureReason, message: string) {
    super(message)
    this.name = 'V2StreamFailure'
    this.kind = reason === 'cut_short' || reason === 'idle' ? 'stream_incomplete' : 'e2e_stream_corrupt'
  }
}

export interface V2StreamOptions {
  secret: V2RequestSecret
  /** The HTTP status the relay presented (the sealed head must equal it). */
  presentedStatus: number
  /** Each data chunk's payload, in order. */
  onData: (payload: Uint8Array) => void
  signal?: AbortSignal
  idleMs?: number
  /** The most data accepted in total. */
  maxDataBytes?: number
}

/** The event of a `data:` line: `{"e2e_init": "<b64>"}` or `{"e2e": "<b64>"}` exactly, else null. */
function sealedEvent(line: string): { name: 'e2e_init' | 'e2e'; value: string } | null {
  if (!line.startsWith('data:')) return null
  let value: unknown
  try {
    value = JSON.parse(line.slice(5).replace(/^ /, ''))
  } catch {
    return null
  }
  if (!isPlainObject(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || (keys[0] !== 'e2e_init' && keys[0] !== 'e2e')) return null
  const field = keys[0] as 'e2e_init' | 'e2e'
  return typeof value[field] === 'string' ? { name: field, value: value[field] as string } : null
}

/**
 * Read a v2 stream to its end (the SDK's `StreamReader` and its line reader, stricter about lines): only blank lines,
 * SSE comments and the exact `e2e_init` and `e2e` events may appear; `e2e_init` exactly once and first; chunks
 * numbered from 0 without a gap, repeat or reordering; chunk 0 the head with a 2xx status equal to the presented one;
 * exactly one end, and after it nothing but blank lines and comments until the body closes. Resolves once the body
 * closed after the sealed end; rejects with V2StreamFailure (or the signal's reason when it aborts).
 */
export async function readV2Stream(body: ReadableStream<Uint8Array>, options: V2StreamOptions): Promise<{ status: number; chunks: number; dataBytes: number }> {
  const idleMs = options.idleMs ?? STREAM_IDLE_MS
  const maxData = options.maxDataBytes ?? MAX_PLAINTEXT_BYTES
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let streamKey: Uint8Array | null = null
  let expected = 0n
  let status: number | null = null
  let ended = false
  let chunks = 0
  let comments = 0
  let dataBytes = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let idleFired = false
  const armIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleFired = true
      void reader.cancel().catch(() => {})
    }, idleMs)
  }
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const fail = (reason: V2StreamFailureReason, message: string): never => {
    throw new V2StreamFailure(reason, message)
  }
  const aad = concat(utf8(AAD_STREAM_V2), options.secret.digest)

  const chunk = (sealed: string) => {
    if (!streamKey) fail('undecryptable', 'a chunk came before e2e_init')
    let raw: Uint8Array
    try {
      raw = b64decode(sealed)
    } catch {
      return fail('undecryptable', 'a stream chunk is not base64')
    }
    if (raw.length < NONCE_BYTES + TAG_BYTES) fail('undecryptable', 'a stream chunk is too short')
    let plain: Uint8Array
    try {
      plain = open(streamKey!, raw, aad)
    } catch {
      return fail('undecryptable', "a stream chunk does not decrypt as this request's")
    }
    if (plain.length < CHUNK_PREFIX_BYTES) fail('undecryptable', 'a stream chunk is shorter than its prefix')
    const kind = plain[0]!
    if (kind !== CHUNK_HEAD && kind !== CHUNK_DATA && kind !== CHUNK_END) fail('undecryptable', 'a stream chunk has an unknown kind')
    const seq = new DataView(plain.buffer, plain.byteOffset + 1, 8).getBigUint64(0)
    const payload = plain.subarray(CHUNK_PREFIX_BYTES)
    if (seq !== expected) fail('out_of_order', `stream chunk ${seq} arrived where chunk ${expected} was due (a chunk was dropped, repeated or reordered)`)
    expected += 1n
    chunks += 1
    if (seq === 0n) {
      if (kind !== CHUNK_HEAD) fail('head', 'the stream does not begin with its sealed head')
      status = parseStatusHeader(payload)
      if (status !== options.presentedStatus) fail('head', `the relay presented HTTP ${options.presentedStatus}; the instance sealed ${status}`)
      if (status < 200 || status >= 300) fail('head', `the stream's sealed status is ${status}, not a success`)
      return
    }
    if (kind === CHUNK_HEAD) fail('head', 'the stream repeats its sealed head')
    if (kind === CHUNK_END) {
      if (payload.length) fail('head', "the stream's sealed end carries data")
      ended = true
      return
    }
    dataBytes += payload.length
    if (dataBytes > maxData) fail('too_large', 'the stream carries more data than accepted')
    options.onData(payload.slice())
  }

  const line = async (raw: string) => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (text === '') return
    if (text.startsWith(':')) {
      comments += 1
      if (comments > MAX_COMMENT_LINES + COMMENT_LINES_PER_CHUNK * chunks) fail('injected', 'too many lines that are not part of the stream')
      return
    }
    if (ended) fail('after_end', 'the stream continues after its sealed end')
    const event = sealedEvent(text)
    if (!event) return fail('injected', 'a line that is not part of the sealed stream')
    if (event.name === 'e2e_init') {
      if (streamKey) fail('undecryptable', 'the stream repeats e2e_init')
      try {
        streamKey = await options.secret.streamKey(event.value)
      } catch {
        fail('undecryptable', "e2e_init does not open as this request's")
      }
    } else {
      chunk(event.value)
    }
    armIdle()
  }

  armIdle()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      try {
        buffer += decoder.decode(value, { stream: true })
      } catch {
        fail('injected', 'the stream is not UTF-8')
      }
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const next = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        await line(next)
        newline = buffer.indexOf('\n')
      }
      if (buffer.length > MAX_STREAM_LINE_BYTES) fail('too_large', 'a stream line exceeds 1 MiB')
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (buffer) await line(buffer)
    if (ended) return { status: status!, chunks, dataBytes }
    if (idleFired) fail('idle', `no stream content for ${Math.round(idleMs / 1000)} seconds`)
    if (!streamKey) fail('cut_short', 'the stream ended without e2e_init')
    if (status === null) fail('cut_short', 'the stream ended before its sealed head')
    return fail('cut_short', 'the stream ended without its sealed end (it was cut short)')
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    void reader.cancel().catch(() => {})
    if (error instanceof V2StreamFailure) throw error
    if (error instanceof V2AnswerError) throw new V2StreamFailure('head', error.message)
    // The connection broke after the sealed end: everything sealed arrived, and nothing came after it.
    if (ended) return { status: status!, chunks, dataBytes }
    if (idleFired) throw new V2StreamFailure('idle', `no stream content for ${Math.round(idleMs / 1000)} seconds`)
    throw new V2StreamFailure('cut_short', 'the stream broke off before its sealed end')
  } finally {
    clearTimeout(idleTimer)
    options.signal?.removeEventListener('abort', onAbort)
    streamKey = null
  }
}
