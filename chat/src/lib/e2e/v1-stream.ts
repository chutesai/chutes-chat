/**
 * Reading an E2E v1 stream from the relay, with the rules of e2ee-proxy's stream reader (lua/e2ee_stream.lua).
 *
 * The relay's stream is SSE lines; only two kinds are used:
 *   data: {"e2e_init": "<base64 ML-KEM ciphertext>"}   exactly once, first
 *   data: {"e2e": "<base64 nonce ‖ ciphertext ‖ tag>"}
 * Everything else (the API's plaintext usage, `e2e_error` text, comments, our backend's keepalives) is ignored and
 * counted, never shown: it is not authenticated. Lines that carry nothing sealed are bounded (count and bytes), and
 * the stream ends as incomplete after IDLE_MS without a sealed chunk.
 *
 * Refused, each ending the call with `e2e_stream_corrupt`: a chunk before `e2e_init`, a second `e2e_init`, a chunk
 * that does not open, a repeated chunk (same nonce), a decrypted line over 8 MiB.
 *
 * A decrypted chunk is the instance's own SSE text. The stream is complete only after the instance's sealed
 * `data: [DONE]`, or once every choice (`n`) had a sealed `finish_reason`; anything else is `stream_incomplete`.
 * Usage is removed from every event with choices (the SDK sends it on every chunk) and kept apart: the last value.
 *
 * What v1 cannot show: a chunk dropped or reordered in the middle (chunks carry no sequence number), including chunks
 * dropped before a forwarded sealed [DONE]. Strict mode (strict.ts) avoids streams for that reason.
 */

import { E2EOpenError, openStreamChunk, openStreamInit, type ResponseKey } from './v1'

/** The longest line (relay or decrypted) kept while waiting for its end. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024
/** Relay lines that carry nothing sealed (blank separators included): a base, plus a few per sealed chunk. */
export const MAX_EXTRA_LINES = 1024
export const EXTRA_LINES_PER_CHUNK = 4
export const MAX_EXTRA_BYTES = 16 * 1024 * 1024
/** The longest wait for the next sealed line (the relay keeps the connection alive every 15 s). */
export const IDLE_MS = 300_000

export type StreamFailureKind = 'e2e_stream_corrupt' | 'stream_incomplete'

export class StreamFailure extends Error {
  constructor(readonly kind: StreamFailureKind, message: string) {
    super(message)
    this.name = 'StreamFailure'
  }
}

export interface StreamStats {
  /** Sealed chunks opened. */
  chunks: number
  /** Relay lines ignored (plaintext, comments, keepalives). */
  ignored: number
  /** Decrypted events that were not JSON objects (never passed on). */
  dropped: number
  /** The instance's sealed [DONE] arrived. */
  sealedDone: boolean
  /** The last usage the instance reported (sealed). */
  usage: Record<string, unknown> | null
}

export interface ReadOptions {
  responseKey: ResponseKey
  /** The request's `n` (choices that must finish). */
  choices?: number
  /** Called with each decrypted event that has choices, usage removed. */
  onEvent: (event: Record<string, unknown>) => void
  signal?: AbortSignal
  idleMs?: number
}

function trimRight(line: string): string {
  return line.replace(/[ \t\r\n]+$/, '')
}

function dataOf(line: string): string | null {
  if (!line.startsWith('data:')) return null
  return line.slice(5).replace(/^[ \t]+/, '').replace(/[ \t\r\n]+$/, '')
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Read the relay's stream to its end. Resolves with the stats when the stream is complete; rejects with a
 * StreamFailure (corrupt or incomplete), or the signal's reason when it aborts.
 */
export async function readV1Stream(body: ReadableStream<Uint8Array>, options: ReadOptions): Promise<StreamStats> {
  const choices = Math.max(1, Math.floor(options.choices ?? 1))
  const idleMs = options.idleMs ?? IDLE_MS
  const stats: StreamStats = { chunks: 0, ignored: 0, dropped: 0, sealedDone: false, usage: null }
  const seen = new Set<string>()
  const openChoices = new Set<number>()
  const finishedChoices = new Set<number>()
  let streamKey: Uint8Array | null = null
  let relayBuffer = ''
  let plainBuffer = ''
  let extraLines = 0
  let extraBytes = 0
  let ended = false

  const reader = body.getReader()
  const decoder = new TextDecoder()
  const plainDecoder = new TextDecoder('utf-8', { fatal: true })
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

  const fail = (kind: StreamFailureKind, message: string): never => {
    ended = true
    throw new StreamFailure(kind, message)
  }

  const complete = () => {
    if (openChoices.size < choices) return false
    for (const index of openChoices) if (!finishedChoices.has(index)) return false
    return true
  }

  const eventLine = (raw: string) => {
    const data = dataOf(trimRight(raw))
    if (data === null || data === '') return
    if (data === '[DONE]') {
      stats.sealedDone = true
      ended = true
      return
    }
    const event = parseObject(data)
    if (!event) {
      stats.dropped += 1
      return
    }
    const eventChoices = event.choices
    if (Array.isArray(eventChoices) && eventChoices.length > 0) {
      eventChoices.forEach((choice, position) => {
        if (!choice || typeof choice !== 'object') return
        const record = choice as Record<string, unknown>
        const index = typeof record.index === 'number' ? record.index : position
        openChoices.add(index)
        if (typeof record.finish_reason === 'string') finishedChoices.add(index)
      })
      if (event.usage !== undefined) {
        if (event.usage && typeof event.usage === 'object') stats.usage = event.usage as Record<string, unknown>
        delete event.usage
      }
      options.onEvent(event)
    } else if (event.usage !== undefined) {
      if (event.usage && typeof event.usage === 'object') stats.usage = event.usage as Record<string, unknown>
    } else if (event.error !== undefined) {
      // A sealed in-band error event (no choices): the instance's own, so it is passed on.
      options.onEvent(event)
    } else {
      stats.dropped += 1
    }
  }

  const plaintext = (text: string) => {
    plainBuffer += text
    let newline = plainBuffer.indexOf('\n')
    while (newline !== -1 && !ended) {
      eventLine(plainBuffer.slice(0, newline))
      plainBuffer = plainBuffer.slice(newline + 1)
      newline = plainBuffer.indexOf('\n')
    }
    if (plainBuffer.length > MAX_LINE_BYTES) fail('e2e_stream_corrupt', 'a decrypted line is too long')
  }

  const extra = (line: string, ignored: boolean) => {
    if (ignored) stats.ignored += 1
    extraLines += 1
    extraBytes += line.length
    if (extraLines > MAX_EXTRA_LINES + EXTRA_LINES_PER_CHUNK * stats.chunks || extraBytes > MAX_EXTRA_BYTES) {
      fail('e2e_stream_corrupt', 'too many relay lines that are not part of the stream')
    }
  }

  const relayLine = async (raw: string) => {
    const line = trimRight(raw)
    if (line === '') return extra(line, false)
    const data = dataOf(line)
    if (data === null) return extra(line, true)
    const event = parseObject(data)
    if (!event) return extra(line, true)
    if (event.e2e_init !== undefined) {
      if (streamKey) fail('e2e_stream_corrupt', 'the stream started twice')
      try {
        streamKey = await openStreamInit(String(event.e2e_init), options.responseKey)
      } catch {
        fail('e2e_stream_corrupt', 'the stream key could not be opened')
      }
      armIdle()
    } else if (event.e2e !== undefined) {
      if (!streamKey) fail('e2e_stream_corrupt', 'a chunk came before the stream started')
      let opened: { plaintext: Uint8Array; nonce: string }
      try {
        opened = openStreamChunk(typeof event.e2e === 'string' ? event.e2e : '', streamKey!)
      } catch (error) {
        return fail('e2e_stream_corrupt', error instanceof E2EOpenError ? error.message : 'a chunk could not be opened')
      }
      if (seen.has(opened.nonce)) fail('e2e_stream_corrupt', 'a stream chunk was repeated')
      seen.add(opened.nonce)
      stats.chunks += 1
      armIdle()
      let text: string
      try {
        text = plainDecoder.decode(opened.plaintext, { stream: true })
      } catch {
        return fail('e2e_stream_corrupt', 'a chunk is not UTF-8')
      }
      plaintext(text)
    } else {
      extra(line, true)
    }
  }

  armIdle()
  try {
    while (!ended) {
      const { done, value } = await reader.read()
      if (done) break
      relayBuffer += decoder.decode(value, { stream: true })
      let newline = relayBuffer.indexOf('\n')
      while (newline !== -1 && !ended) {
        const line = relayBuffer.slice(0, newline)
        relayBuffer = relayBuffer.slice(newline + 1)
        await relayLine(line)
        newline = relayBuffer.indexOf('\n')
      }
      if (relayBuffer.length > MAX_LINE_BYTES) fail('e2e_stream_corrupt', 'a relay line is too long')
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (!ended) {
      if (relayBuffer) await relayLine(relayBuffer)
      if (!ended && plainBuffer) eventLine(plainBuffer)
    }
    if (stats.sealedDone || complete()) {
      void reader.cancel().catch(() => {})
      return stats
    }
    if (idleFired) fail('stream_incomplete', `no stream content for ${Math.round(idleMs / 1000)} seconds`)
    return fail('stream_incomplete', 'the stream ended before the model finished')
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (error instanceof StreamFailure) {
      void reader.cancel().catch(() => {})
      throw error
    }
    if (idleFired) throw new StreamFailure('stream_incomplete', `no stream content for ${Math.round(idleMs / 1000)} seconds`)
    throw new StreamFailure('stream_incomplete', 'the stream broke off before the model finished')
  } finally {
    clearTimeout(idleTimer)
    options.signal?.removeEventListener('abort', onAbort)
    streamKey = null
  }
}

/**
 * The events a complete (non-stream) chat completion stands for, as a stream would carry them (the buffered mode,
 * e2ee-proxy's `synthesize`): one event with each choice's role, content, reasoning and tool calls, then one with
 * each choice's finish reason.
 */
export function synthesizeEvents(answer: Record<string, unknown>): Record<string, unknown>[] {
  const choices = Array.isArray(answer.choices) ? answer.choices : []
  const deltas: Record<string, unknown>[] = []
  const finishes: Record<string, unknown>[] = []
  choices.forEach((raw, position) => {
    const choice = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const message = choice.message && typeof choice.message === 'object' ? (choice.message as Record<string, unknown>) : {}
    const delta: Record<string, unknown> = { role: message.role ?? 'assistant' }
    for (const field of ['content', 'reasoning_content', 'reasoning', 'refusal']) {
      if (message[field] !== undefined && message[field] !== null) delta[field] = message[field]
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      delta.tool_calls = message.tool_calls.map((call, index) => ({ ...(call as Record<string, unknown>), index }))
    }
    const index = typeof choice.index === 'number' ? choice.index : position
    deltas.push({ index, delta, finish_reason: null })
    finishes.push({ index, delta: {}, finish_reason: typeof choice.finish_reason === 'string' ? choice.finish_reason : 'stop' })
  })
  return [{ choices: deltas }, { choices: finishes }]
}
