/**
 * The v1 stream reader against the faulty streams of e2ee-proxy's stub (tests/stub/stub_chutes.py's behaviour
 * switches: truncation, duplicates, injected plaintext and e2e_error, a chunk before init, a second init, a tampered
 * chunk, n > 1, merged chunks, CRLF), sealed here for real with the same crypto as an instance.
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { beforeAll, describe, expect, it } from 'vitest'
import { b64encode, concat, utf8 } from './bytes'
import { loadMlkem, mlkemEncaps } from './mlkem'
import { deriveKey, INFO_STREAM, ResponseKey } from './v1'
import { readV1Stream, StreamFailure, synthesizeEvents } from './v1-stream'

beforeAll(async () => {
  await loadMlkem(new Uint8Array(readFileSync(new URL('./mlkem.wasm', import.meta.url))))
})

interface Instance {
  init: string
  seal(plaintext: string, nonce?: Uint8Array): string
}

async function instanceFor(responseKey: ResponseKey): Promise<Instance> {
  const { ciphertext, sharedSecret } = mlkemEncaps(responseKey.publicKey)
  const key = await deriveKey(sharedSecret, ciphertext, INFO_STREAM)
  return {
    init: `data: ${JSON.stringify({ e2e_init: b64encode(ciphertext) })}\n\n`,
    seal(plaintext, nonce) {
      const n = nonce ?? crypto.getRandomValues(new Uint8Array(12))
      const sealed = concat(n, chacha20poly1305(key, n).encrypt(utf8(plaintext)))
      return `data: ${JSON.stringify({ e2e: b64encode(sealed) })}\n\n`
    },
  }
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null, index = 0) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index, delta, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`
const usageOnly = `data: ${JSON.stringify({ id: 'c', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`
const done = 'data: [DONE]\n\n'

function body(parts: string[], { split = 7 }: { split?: number } = {}): ReadableStream<Uint8Array> {
  const bytes = utf8(parts.join(''))
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split))
      controller.close()
    },
  })
}

async function run(build: (instance: Instance) => string[], options: { choices?: number; idleMs?: number; stream?: ReadableStream<Uint8Array> } = {}) {
  const responseKey = new ResponseKey()
  const instance = await instanceFor(responseKey)
  const events: Record<string, unknown>[] = []
  const result = readV1Stream(options.stream ?? body(build(instance)), {
    responseKey,
    choices: options.choices,
    idleMs: options.idleMs,
    onEvent: (event) => events.push(event),
  })
  return { result, events }
}

const text = (events: Record<string, unknown>[]) =>
  events.map((e) => ((e.choices as Array<{ delta?: { content?: string } }>)[0]?.delta?.content ?? '')).join('')

describe('readV1Stream', () => {
  it('opens a whole stream: events in order, usage removed and kept apart, complete on the sealed [DONE]', async () => {
    const { result, events } = await run((i) => [
      ': keepalive\n\n',
      i.init,
      i.seal(chunk({ role: 'assistant', content: '' })),
      i.seal(chunk({ content: 'hello' })),
      'data: {"usage": {"prompt_tokens": 999}}\n\n', // the API's plaintext usage line: ignored
      i.seal(chunk({ content: ' world' })),
      i.seal(chunk({}, 'stop')),
      i.seal(usageOnly),
      i.seal(done),
    ])
    const stats = await result
    expect(text(events)).toBe('hello world')
    expect(events.every((e) => !('usage' in e))).toBe(true)
    expect(stats.sealedDone).toBe(true)
    expect(stats.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
    expect(stats.ignored).toBe(2)
  })

  it('never passes relay plaintext on: injected content, e2e_error and comments are ignored', async () => {
    const { result, events } = await run((i) => [
      i.init,
      i.seal(chunk({ content: 'real' })),
      'data: {"choices":[{"index":0,"delta":{"content":"relay text"}}]}\n\n',
      'data: {"e2e_error": "relay says hi"}\n\n',
      'event: message\n',
      i.seal(chunk({}, 'stop')),
      i.seal(done),
    ])
    await result
    expect(text(events)).toBe('real')
  })

  it('a truncated stream (no finish, no [DONE]) is incomplete', async () => {
    const { result, events } = await run((i) => [i.init, i.seal(chunk({ content: 'par' })), i.seal(chunk({ content: 'tial' }))])
    await expect(result).rejects.toMatchObject({ kind: 'stream_incomplete' })
    expect(text(events)).toBe('partial')
  })

  it('every choice finished is complete without [DONE]; n=2 needs both', async () => {
    const one = await run((i) => [i.init, i.seal(chunk({ content: 'a' })), i.seal(chunk({}, 'stop'))])
    await expect(one.result).resolves.toMatchObject({ sealedDone: false })
    const two = await run((i) => [i.init, i.seal(chunk({ content: 'a' }, null, 0)), i.seal(chunk({ content: 'b' }, null, 1)), i.seal(chunk({}, 'stop', 0))], { choices: 2 })
    await expect(two.result).rejects.toMatchObject({ kind: 'stream_incomplete' })
    // Cut before choice 1 ever appeared: still incomplete.
    const cut = await run((i) => [i.init, i.seal(chunk({ content: 'a' }, 'stop', 0))], { choices: 2 })
    await expect(cut.result).rejects.toMatchObject({ kind: 'stream_incomplete' })
  })

  it.each([
    ['a repeated chunk', (i: Instance) => {
      const nonce = new Uint8Array(12).fill(7)
      const line = i.seal(chunk({ content: 'x' }), nonce)
      return [i.init, line, line, i.seal(done)]
    }],
    ['a chunk before the init', (i: Instance) => [i.seal(chunk({ content: 'x' })), i.init, i.seal(done)]],
    ['a second init', (i: Instance) => [i.init, i.seal(chunk({ content: 'x' })), i.init, i.seal(done)]],
    ['a tampered chunk', (i: Instance) => {
      const line = i.seal(chunk({ content: 'x' }))
      const value = JSON.parse(line.slice(6)) as { e2e: string }
      const bytes = Uint8Array.from(atob(value.e2e), (c) => c.charCodeAt(0))
      bytes[20]! ^= 1
      return [i.init, `data: ${JSON.stringify({ e2e: b64encode(bytes) })}\n\n`, i.seal(done)]
    }],
    ['a chunk that is not base64', (i: Instance) => [i.init, 'data: {"e2e": "!!!"}\n\n', i.seal(done)]],
  ])('%s is e2e_stream_corrupt', async (_name, build) => {
    const { result } = await run(build)
    await expect(result).rejects.toMatchObject({ kind: 'e2e_stream_corrupt' })
  })

  it('an init sealed to another key is corrupt', async () => {
    const other = await instanceFor(new ResponseKey())
    const responseKey = new ResponseKey()
    const result = readV1Stream(body([other.init, other.seal(done)]), { responseKey, onEvent: () => {} })
    // The ML-KEM decapsulation answers some key (implicit rejection), so the first chunk fails to open.
    await expect(result).rejects.toBeInstanceOf(StreamFailure)
  })

  it('reads merged chunks, CRLF lines and one-byte reads', async () => {
    const { result, events } = await run(
      (i) => [i.init.replace(/\n/g, '\r\n'), i.seal(chunk({ content: 'a' }) + chunk({ content: 'b' })), i.seal(chunk({}, 'stop') + done)],
    )
    await result
    expect(text(events)).toBe('ab')
    const responseKey = new ResponseKey()
    const i = await instanceFor(responseKey)
    const seen: Record<string, unknown>[] = []
    await readV1Stream(body([i.init, i.seal(chunk({ content: 'z' })), i.seal(done)], { split: 1 }), { responseKey, onEvent: (e) => seen.push(e) })
    expect(text(seen)).toBe('z')
  })

  it('ignores what follows the sealed [DONE]', async () => {
    const { result, events } = await run((i) => [i.init, i.seal(chunk({ content: 'a' }) + done + chunk({ content: 'late' }))])
    await result
    expect(text(events)).toBe('a')
  })

  it('passes a sealed in-band error event on', async () => {
    const { result, events } = await run((i) => [i.init, i.seal(`data: ${JSON.stringify({ error: { message: 'context too long', code: 400 } })}\n\n`), i.seal(done)])
    await result
    expect(events).toEqual([{ error: { message: 'context too long', code: 400 } }])
  })

  it('bounds the relay lines that carry nothing sealed', async () => {
    const { result } = await run((i) => [i.init, ...Array.from({ length: 1100 }, () => ': keepalive\n'), i.seal(done)])
    await expect(result).rejects.toMatchObject({ kind: 'e2e_stream_corrupt' })
  })

  it('ends as incomplete when no sealed chunk comes for the idle time', async () => {
    const responseKey = new ResponseKey()
    const i = await instanceFor(responseKey)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8(i.init + i.seal(chunk({ content: 'a' }))))
      },
    })
    await expect(readV1Stream(stream, { responseKey, idleMs: 50, onEvent: () => {} })).rejects.toMatchObject({ kind: 'stream_incomplete' })
  })

  it('an abort ends the read with the abort, not a stream failure', async () => {
    const responseKey = new ResponseKey()
    const i = await instanceFor(responseKey)
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(utf8(i.init)) } })
    const controller = new AbortController()
    const reading = readV1Stream(stream, { responseKey, signal: controller.signal, onEvent: () => {} })
    controller.abort(new DOMException('stopped', 'AbortError'))
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('synthesizeEvents', () => {
  it('turns a completion into a delta event and a finish event', () => {
    const events = synthesizeEvents({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi', reasoning_content: 'r', tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    })
    expect(events[0]).toEqual({
      choices: [{ index: 0, finish_reason: null, delta: { role: 'assistant', content: 'hi', reasoning_content: 'r', tool_calls: [{ index: 0, id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }] } }],
    })
    expect(events[1]).toEqual({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  })
})
