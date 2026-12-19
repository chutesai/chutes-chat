/**
 * Stop ends the call on the server (behind Cloud Run the fetch abort never reaches the backend, so without a cancel a
 * stopped reply would keep generating and billing). The page stops at once. A send carries its own `generation_id` and
 * is cancelled with it once the response's headers are in; image and title calls carry a `request_id`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { auth } from './auth'

const encoder = new TextEncoder()
const frame = (event: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Stream { push(event: Record<string, unknown>): void; end(): void; aborted: boolean }
interface Pending { url: string; answer(status: number, body?: unknown): void; aborted: boolean }
let streams: Stream[]
let pendingCalls: Pending[]
let calls: Array<{ url: string; init: RequestInit }>
let cancelStatus: number | 'network'
let headersGate: Promise<void> | null

beforeEach(() => {
  streams = []
  pendingCalls = []
  calls = []
  cancelStatus = 204
  headersGate = null
  auth.setCsrfToken('csrf-1')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    if (url.endsWith('/messages/cancel')) {
      if (cancelStatus === 'network') throw new TypeError('Failed to fetch')
      return new Response(null, { status: cancelStatus })
    }
    if (url.endsWith('/api/auth/logout') || url.endsWith('/auth/clear-site-data')) return new Response(null, { status: 204 })
    if (url.endsWith('/images/generate') || url.endsWith('/titles/generate')) {
      return new Promise<Response>((resolve, reject) => {
        const pending: Pending = {
          url,
          aborted: false,
          answer: (status, body) => resolve(new Response(body === undefined ? null : JSON.stringify(body), { status })),
        }
        init.signal?.addEventListener('abort', () => {
          pending.aborted = true
          reject(new DOMException('aborted', 'AbortError'))
        })
        pendingCalls.push(pending)
      })
    }
    if (headersGate) await headersGate
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream: Stream = {
      push: (event) => controller.enqueue(frame(event)),
      end: () => controller.close(),
      aborted: false,
    }
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
    init.signal?.addEventListener('abort', () => {
      stream.aborted = true
      try { controller.error(new DOMException('aborted', 'AbortError')) } catch { /* closed */ }
    })
    streams.push(stream)
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function send(signal: AbortSignal) {
  const seen = {
    errors: [] as Array<[string, string | undefined, string | undefined]>,
    chunks: [] as string[],
    started: [] as unknown[],
    done: 0,
  }
  const pending = api.sendMessage({
    chatId: 'c', message: 'm', messageHistory: [], model: 'model', maxTokens: 10, signal,
    onStart: (meta) => seen.started.push(meta),
    onChunk: (chunk) => seen.chunks.push(chunk),
    onDone: () => { seen.done += 1 },
    onError: (error, kind, partial) => seen.errors.push([error, kind, partial]),
  })
  return { seen, pending }
}

const bodyOf = (call: { init: RequestInit }) => JSON.parse(String(call.init.body)) as Record<string, unknown>
const cancels = () => calls.filter((c) => c.url === '/api/chat/messages/cancel')
const cancelBodies = () => cancels().map(bodyOf)
/** The `generation_id` the n-th send carried. */
const sentId = (n = 0) => String(bodyOf(calls.filter((c) => c.url === '/api/chat/messages/send')[n]).generation_id)
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error('not yet') })
const startFrame = (id: string) => ({ type: 'start', generation_id: id, user_message_id: 'u', assistant_message_id: 'a' })
const aborted = (seen: ReturnType<typeof send>['seen']) => seen.errors.map(([error, kind]) => [error, kind])

describe('Stop ends the generation on the server', () => {
  it('sends its own generation id with the send', async () => {
    const { pending } = send(new AbortController().signal)
    await until(() => streams.length === 1)
    expect(sentId()).toMatch(UUID)
    streams[0].push({ type: 'done', full_response: 'x' })
    await pending
    // Each send has its own.
    const second = send(new AbortController().signal)
    await until(() => streams.length === 2)
    expect(sentId(1)).toMatch(UUID)
    expect(sentId(1)).not.toBe(sentId(0))
    streams[1].push({ type: 'done', full_response: 'x' })
    await second.pending
  })

  it('sends the cancel with that id, then ends the stream; the page stops at once', async () => {
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    streams[0].push({ type: 'chunk', content: 'one ' })
    await until(() => seen.chunks.length === 1)
    stop.abort()
    await pending
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    await until(() => cancels().length === 1)
    const cancel = cancels()[0]
    expect(cancel.init.method).toBe('POST')
    expect(bodyOf(cancel)).toEqual({ generation_id: sentId() })
    expect(new Headers(cancel.init.headers).get('X-CSRF-Token')).toBe('csrf-1')
    expect(streams[0].aborted).toBe(true)
    // Nothing more reaches the page.
    expect(seen.chunks).toEqual(['one '])
    expect(seen.done).toBe(0)
  })

  it('cancels at once when stopped before the start frame, and shows nothing of the stream', async () => {
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => streams.length === 1)
    stop.abort()
    await pending
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    await until(() => cancels().length === 1)
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }])
    // Read on, unseen, until the backend ends the stream (or a start frame names the generation).
    streams[0].push(startFrame(sentId()))
    await until(() => streams[0].aborted)
    expect(cancels()).toHaveLength(1)
    expect(seen.started).toEqual([])
    expect(seen.chunks).toEqual([])
    expect(seen.errors).toHaveLength(1)
  })

  it('also cancels the start frame’s id when the backend named the generation differently', async () => {
    const stop = new AbortController()
    send(stop.signal)
    await until(() => streams.length === 1)
    stop.abort()
    await until(() => cancels().length === 1)
    streams[0].push(startFrame('server-id'))
    await until(() => cancels().length === 2)
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }, { generation_id: 'server-id' }])
    await until(() => streams[0].aborted)
  })

  it('ends the stream at once when the start frame came without an id (the send’s own id is cancelled)', async () => {
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => streams.length === 1)
    streams[0].push({ type: 'start' })
    await until(() => seen.started.length === 1)
    stop.abort()
    await pending
    await until(() => streams[0].aborted)
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }])
  })

  it('waits for the response headers before cancelling (the backend registers the run before sending them)', async () => {
    let release!: () => void
    headersGate = new Promise((resolve) => { release = resolve })
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => calls.length === 1)
    stop.abort()
    await pending
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cancels()).toHaveLength(0)
    release()
    await until(() => cancels().length === 1)
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }])
  })

  it('stops reading after a bound when the stream neither starts nor ends', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    const { pending } = send(stop.signal)
    await vi.waitFor(() => { if (streams.length !== 1) throw new Error('not yet') })
    stop.abort()
    await pending
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    expect(streams[0].aborted).toBe(true)
    expect(cancels()).toHaveLength(1)
  })

  it('sends no cancel when the stream ends on its own', async () => {
    const finished = new AbortController()
    const first = send(finished.signal)
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    streams[0].push({ type: 'done', full_response: 'x', generation_id: sentId(), user_message_id: 'u', assistant_message_id: 'a' })
    await first.pending
    finished.abort()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(first.seen.done).toBe(1)
    expect(cancels()).toHaveLength(0)
  })

  it('treats a cancelled frame like a Stop: what arrived stays, no error, no cancel sent', async () => {
    const { seen, pending } = send(new AbortController().signal)
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    streams[0].push({ type: 'chunk', content: 'half ' })
    streams[0].push({ type: 'cancelled', generation_id: sentId(), user_message_id: 'u', assistant_message_id: 'a' })
    await pending
    expect(seen.errors).toEqual([['aborted', 'aborted', 'half ']])
    expect(seen.done).toBe(0)
    expect(cancels()).toHaveLength(0)
  })

  it.each([500, 502, 404, 401, 'network'] as const)('keeps a cancel that fails (%s) silent', async (status) => {
    cancelStatus = status
    auth.updateUser({ id: 'u1' } as never)
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    await until(() => seen.started.length === 1)
    stop.abort()
    await pending
    await until(() => cancels().length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    // A refused cancel is no sign-out.
    expect(auth.getUser()).toEqual({ id: 'u1' })
    if (status === 404 || status === 401) {
      // Final answers: no retry.
      await new Promise((resolve) => setTimeout(resolve, api.CANCEL_RETRY_FIRST_MS + 50))
      expect(cancels()).toHaveLength(1)
    } else {
      // Retried, here until it lands (which ends the retries before the next test).
      cancelStatus = 204
      await until(() => cancels().length === 2)
    }
  })

  it('retries a failed cancel with backoff until the backend answers it', async () => {
    vi.useFakeTimers()
    auth.updateUser({ id: 'u1' } as never)
    const answers: Array<number | 'network'> = [503, 'network', 502, 429, 204]
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await vi.waitFor(() => { if (streams.length !== 1) throw new Error('not yet') })
    streams[0].push(startFrame(sentId()))
    await vi.waitFor(() => { if (seen.started.length !== 1) throw new Error('not yet') })
    cancelStatus = answers.shift()!
    stop.abort()
    await pending
    // Step the clock until each try lands; answer the next one differently.
    const times: number[] = []
    for (let step = 0; times.length < 5 && step < 1000; step += 1) {
      if (cancels().length > times.length) {
        times.push(Date.now())
        if (answers.length > 0) cancelStatus = answers.shift()!
        continue
      }
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(cancels()).toHaveLength(5)
    // The pauses grow: 250, 500, 1000, 2000 ms.
    const pauses = times.slice(1).map((t, i) => t - times[i])
    expect(pauses).toEqual([250, 500, 1000, 2000])
    expect(new Set(cancelBodies().map((b) => b.generation_id))).toEqual(new Set([sentId()]))
    // Answered (204): no more tries.
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    expect(cancels()).toHaveLength(5)
  })

  it('stops retrying after CANCEL_WAIT_MS, or once signed out', async () => {
    vi.useFakeTimers()
    auth.updateUser({ id: 'u1' } as never)
    cancelStatus = 503
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await vi.waitFor(() => { if (streams.length !== 1) throw new Error('not yet') })
    streams[0].push(startFrame(sentId()))
    await vi.waitFor(() => { if (seen.started.length !== 1) throw new Error('not yet') })
    stop.abort()
    await pending
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    const tries = cancels().length
    expect(tries).toBeGreaterThan(5)
    expect(tries).toBeLessThan(25) // backoff, not a tight loop
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    expect(cancels()).toHaveLength(tries)

    const second = new AbortController()
    const again = send(second.signal)
    await vi.waitFor(() => { if (streams.length !== 2) throw new Error('not yet') })
    streams[1].push(startFrame(sentId(1)))
    await vi.waitFor(() => { if (again.seen.started.length !== 1) throw new Error('not yet') })
    second.abort()
    await again.pending
    await vi.advanceTimersByTimeAsync(0)
    const before = cancels().length
    auth.clearAuth()
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    expect(cancels().length).toBe(before)
  })

  it('sends nothing when stopped before the request went out', async () => {
    const stop = new AbortController()
    stop.abort()
    const { seen, pending } = send(stop.signal)
    await pending
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    expect(calls).toHaveLength(0)
  })

  it('cancels each generation of a multi-model compare', async () => {
    const stops = [new AbortController(), new AbortController()]
    const sends = stops.map((stop) => send(stop.signal))
    await until(() => streams.length === 2)
    streams[0].push(startFrame(sentId(0)))
    streams[1].push(startFrame(sentId(1)))
    await until(() => sends.every((s) => s.seen.started.length === 1))
    for (const stop of stops) stop.abort()
    await Promise.all(sends.map((s) => s.pending))
    await until(() => cancels().length === 2)
    expect(cancelBodies().map((b) => b.generation_id).sort()).toEqual([sentId(0), sentId(1)].sort())
  })
})

describe('Stop ends image and title calls on the server', () => {
  it('gives an image call a request id, and cancels it with that id on Stop', async () => {
    auth.updateUser({ id: 'u1' } as never)
    const stop = new AbortController()
    const result = api.generateImage({ model: 'img', prompt: 'a fox', signal: stop.signal })
    await until(() => pendingCalls.length === 1)
    const requestId = bodyOf(calls[0]).request_id
    expect(requestId).toMatch(UUID)
    stop.abort()
    // The page stops at once.
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await until(() => cancels().length === 1)
    expect(cancelBodies()).toEqual([{ request_id: requestId }])
    expect(new Headers(cancels()[0].init.headers).get('X-CSRF-Token')).toBe('csrf-1')
    // The call answers 499 once the cancel lands; no more cancels after that.
    pendingCalls[0].answer(499)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cancels()).toHaveLength(1)
  })

  it('repeats the cancel until the call answers (one sent before the backend registered it finds nothing)', async () => {
    vi.useFakeTimers()
    auth.updateUser({ id: 'u1' } as never)
    const stop = new AbortController()
    const result = api.generateTitle('first exchange', stop.signal)
    result.catch(() => {})
    await vi.waitFor(() => { if (pendingCalls.length !== 1) throw new Error('not yet') })
    stop.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(cancels()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(api.CANCEL_REPEAT_MS)
    expect(cancels()).toHaveLength(2)
    expect(new Set(cancelBodies().map((b) => b.request_id)).size).toBe(1)
    pendingCalls[0].answer(499)
    await vi.advanceTimersByTimeAsync(api.CANCEL_REPEAT_MS * 3)
    expect(cancels()).toHaveLength(2)
  })

  it('drops a stopped call that never answers after a bound', async () => {
    vi.useFakeTimers()
    auth.updateUser({ id: 'u1' } as never)
    const stop = new AbortController()
    api.generateImage({ model: 'img', prompt: 'a fox', signal: stop.signal }).catch(() => {})
    await vi.waitFor(() => { if (pendingCalls.length !== 1) throw new Error('not yet') })
    stop.abort()
    await vi.advanceTimersByTimeAsync(api.CANCEL_WAIT_MS)
    expect(pendingCalls[0].aborted).toBe(true)
    const sent = cancels().length
    await vi.advanceTimersByTimeAsync(api.CANCEL_REPEAT_MS * 3)
    expect(cancels()).toHaveLength(sent)
  })

  it('treats a 499 answer (cancelled elsewhere) as a stop, not an error', async () => {
    const image = api.generateImage({ model: 'img', prompt: 'a fox' })
    const title = api.generateTitle('first exchange')
    await until(() => pendingCalls.length === 2)
    for (const call of pendingCalls) call.answer(499)
    await expect(image).rejects.toMatchObject({ name: 'AbortError' })
    await expect(title).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancels()).toHaveLength(0)
  })

  it('sends no cancel for a call that answered, and nothing at all for one stopped before it went out', async () => {
    const stop = new AbortController()
    const title = api.generateTitle('first exchange', stop.signal)
    await until(() => pendingCalls.length === 1)
    pendingCalls[0].answer(200, { title: 'Foxes' })
    await expect(title).resolves.toBe('Foxes')
    stop.abort()
    const early = new AbortController()
    early.abort()
    await expect(api.generateImage({ model: 'img', prompt: 'a fox', signal: early.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cancels()).toHaveLength(0)
    expect(pendingCalls).toHaveLength(1)
  })
})

describe('sign-out with calls still running', () => {
  it('cancels a generating reply before ending the session (the cancel still needs the session)', async () => {
    auth.updateUser({ id: 'u1' } as never)
    const stop = new AbortController()
    const { seen, pending } = send(stop.signal)
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    await until(() => seen.started.length === 1)
    await api.signOut()
    await pending
    const order = calls.map((c) => c.url).filter((u) => u !== '/api/chat/messages/send')
    expect(order.slice(0, 2)).toEqual(['/api/chat/messages/cancel', '/api/auth/logout'])
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }])
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
  })

  it('cancels image and title calls too', async () => {
    auth.updateUser({ id: 'u1' } as never)
    const image = api.generateImage({ model: 'img', prompt: 'a fox' })
    const title = api.generateTitle('first exchange')
    image.catch(() => {})
    title.catch(() => {})
    await until(() => pendingCalls.length === 2)
    const ids = calls.slice(0, 2).map((c) => bodyOf(c).request_id)
    const signingOut = api.signOut()
    await until(() => cancels().length === 2)
    for (const call of pendingCalls) call.answer(499)
    await signingOut
    await expect(image).rejects.toMatchObject({ name: 'AbortError' })
    await expect(title).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelBodies().map((b) => b.request_id).sort()).toEqual([...ids].sort())
    const order = calls.map((c) => c.url).filter((u) => !u.endsWith('/generate'))
    expect(order.indexOf('/api/auth/logout')).toBeGreaterThan(order.lastIndexOf('/api/chat/messages/cancel'))
  })

  it('ends the session even when a page callback throws while its call is stopped', async () => {
    auth.updateUser({ id: 'u1' } as never)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stop = new AbortController()
    let started = false
    const pending = api.sendMessage({
      chatId: 'c', message: 'm', messageHistory: [], model: 'model', maxTokens: 10, signal: stop.signal,
      onStart: () => { started = true },
      onChunk: () => {},
      onDone: () => {},
      onError: () => { throw new Error('a broken page callback') },
    })
    await until(() => streams.length === 1)
    streams[0].push(startFrame(sentId()))
    await until(() => started)
    await expect(api.signOut()).resolves.toBe(true)
    await pending
    // The cancel still went out first, and the session ended.
    const order = calls.map((c) => c.url).filter((u) => u !== '/api/chat/messages/send')
    expect(order).toEqual(['/api/chat/messages/cancel', '/api/auth/logout', '/auth/clear-site-data'])
  })

  it('waits for the cancel’s answer, not for the stream to end', async () => {
    auth.updateUser({ id: 'u1' } as never)
    const { seen, pending } = send(new AbortController().signal)
    await until(() => streams.length === 1)
    // No start frame yet: a stopped send would read on for one; the sign-out doesn't wait for that.
    await api.signOut()
    await pending
    expect(aborted(seen)).toEqual([['aborted', 'aborted']])
    expect(cancelBodies()).toEqual([{ generation_id: sentId() }])
    expect(calls.map((c) => c.url)).toContain('/api/auth/logout')
    expect(streams[0].aborted).toBe(false)
    streams[0].end()
  })

  it('doesn’t hold a sign-out up when nothing is running', async () => {
    await api.signOut()
    expect(calls.map((c) => c.url)).toEqual(['/api/auth/logout', '/auth/clear-site-data'])
  })
})
