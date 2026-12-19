/**
 * The end-to-end encrypted turn through `api.sendMessage` (and titles, summaries, image mode) against a stand-in relay
 * whose instances open and seal E2E v1 for real (testing/fake-relay.ts). Attestation is stubbed here (attest-client):
 * the verifier itself has its own suite in chutes-attest, and the Playwright specs run the worker.
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstanceVerdict, VerifyRequest } from './attest-types'

const verifier = vi.hoisted(() => ({
  answer: null as null | ((request: VerifyRequest) => InstanceVerdict[]),
}))

vi.mock('./attest-client', () => ({
  verifyListedInstances: vi.fn(async (request: VerifyRequest) => verifier.answer!(request)),
  evidenceBundle: vi.fn(async () => null),
  stopAttestation: vi.fn(),
}))

import * as api from '../api'
import { auth } from '../auth'
import { utf8 } from './bytes'
import { resetInstances } from './instances'
import { loadMlkem } from './mlkem'
import { E2E_MODELS } from './models'
import { createFakeRelay, verifiedVerdictFor, type Behaviour } from './testing/fake-relay'

const MODEL = 'Qwen/Qwen3.6-27B-TEE'
const CHUTE = E2E_MODELS[MODEL]!
const IMAGE_CHUTE = '2cc39ac2-4e9f-50de-849f-e99e45729396'

beforeAll(async () => {
  await loadMlkem(new Uint8Array(readFileSync(new URL('./mlkem.wasm', import.meta.url))))
})

let relay: ReturnType<typeof createFakeRelay>
let imageRelay: ReturnType<typeof createFakeRelay>
let wire: Array<{ url: string; body: unknown }>
let catalog: unknown = { models: [{ id: MODEL, confidential_compute: true, context_length: 32768, max_output_length: 4096, supports_tools: true, supported_features: ['tools'] }, { id: 'plain/model', confidential_compute: false, context_length: 32768 }] }

function install(options: Behaviour = {}, instances = 2) {
  relay = createFakeRelay({ chuteId: CHUTE, instances, behaviour: options })
  imageRelay = createFakeRelay({ chuteId: IMAGE_CHUTE, instances: 1 })
  wire = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    wire.push({ url, body: init.body })
    const path = new URL(url, 'http://chat.test').pathname
    if (path === '/api/chat/models') return catalog ? new Response(JSON.stringify(catalog), { status: 200 }) : new Response('{}', { status: 503 })
    if (path === '/api/chat/models/images') return new Response(JSON.stringify({ models: [{ id: 'z-image-turbo', kind: 'generate' }], defaults: { generate: 'z-image-turbo' } }), { status: 200 })
    if (path === '/api/chat/messages/send') return new Response('data: {"type":"done","full_response":"plain path"}\n\n', { status: 200 })
    const headers = new Headers(init.headers)
    if (path === `/api/chat/e2e/instances/${IMAGE_CHUTE}` || headers.get('X-Chute-Id') === IMAGE_CHUTE) return imageRelay.fetch(input, init)
    return relay.fetch(input, init)
  }))
}

function verifyAll(level: 'strong' | 'vm' = 'vm', refuse: (instanceId: string) => boolean = () => false) {
  verifier.answer = (request) => request.instances.map((instance) => {
    const verdict = verifiedVerdictFor(request.chuteId, instance, level)
    return refuse(instance.instanceId) ? { ...verdict, verified: false, level: null, code: 'key_binding' as const, validUntil: null } : verdict
  })
}

interface Run {
  chunks: string[]
  done: string | null
  error: { message: string; kind?: string; partial?: string } | null
  records: unknown[]
  images: api.ImageFrame[]
  tools: api.ToolStatusFrame[]
  stats: unknown[]
}

async function send(overrides: Partial<api.SendMessageParams> = {}): Promise<Run> {
  const run: Run = { chunks: [], done: null, error: null, records: [], images: [], tools: [], stats: [] }
  await api.sendMessage({
    chatId: 'chat-1',
    message: 'hello secret',
    messageHistory: [{ id: 'u1', role: 'user', content: 'hello secret' }],
    model: MODEL,
    maxTokens: 512,
    onChunk: (chunk) => run.chunks.push(chunk),
    onDone: (full) => { run.done = full },
    onError: (message, kind, partial) => { run.error = { message, kind, partial } },
    onE2E: (record) => run.records.push(record),
    onImage: (frame) => run.images.push(frame),
    onToolStatus: (frame) => run.tools.push(frame),
    onContextStats: (stats) => run.stats.push(stats),
    ...overrides,
  })
  return run
}

const invokes = () => relay.calls.filter((call) => call.path === '/api/chat/e2e/invoke')

function noPlaintextOnTheWire(secret: string) {
  for (const { body } of wire) {
    if (body === undefined || body === null) continue
    const bytes = typeof body === 'string' ? utf8(body) : new Uint8Array(body as ArrayBuffer)
    expect(new TextDecoder().decode(bytes).includes(secret)).toBe(false)
  }
}

beforeEach(() => {
  resetInstances()
  api.clearModelCache?.()
  catalog = { models: [{ id: MODEL, confidential_compute: true, context_length: 32768, max_output_length: 4096, supports_tools: true, supported_features: ['tools'] }, { id: 'plain/model', confidential_compute: false, context_length: 32768 }] }
  auth.updateUser({ id: 'u', chutes_user_id: 'u', chutes_connected: true, has_encryption_pin: true, is_active: true, e2e_inference: true })
  auth.setCsrfToken('csrf')
  verifyAll()
})

afterEach(() => {
  vi.unstubAllGlobals()
  auth._resetForTests()
})

describe('sendMessage with E2E inference on', () => {
  it('runs a TEE model end to end encrypted: verified instance, sealed request, opened stream, record per reply', async () => {
    install()
    const run = await send()
    expect(run.error).toBeNull()
    expect(run.done).toBe('echo: hello secret')
    expect(run.chunks.join('')).toBe('echo: hello secret')
    expect(run.records).toEqual([expect.objectContaining({ protocol: 'v1', level: 'vm', chute_id: CHUTE, gpus: { attested: 1, total: 8 } })])
    expect(run.stats).toHaveLength(1)
    const [call] = invokes()
    expect(call!.headers).toMatchObject({ 'x-chute-id': CHUTE, 'x-e2e-stream': 'true', 'x-e2e-path': '/v1/chat/completions', 'x-csrf-token': 'csrf' })
    expect(call!.headers['x-chat-request-id']).toMatch(/^[0-9a-f-]{36}$/)
    // What the instance opened: the composed request, starting with the date line.
    const body = call!.body!
    expect(body.model).toBe(MODEL)
    expect(body.stream).toBe(true)
    expect(body.max_tokens).toBe(512)
    const messages = body.messages as Array<{ role: string; content: string }>
    expect(messages[0]!.role).toBe('system')
    expect(messages[0]!.content).toMatch(/^Current date: /)
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: 'hello secret' })
    noPlaintextOnTheWire('hello secret')
  })

  it('sends nothing when no listed instance verifies', async () => {
    install()
    verifyAll('vm', () => true)
    const run = await send()
    expect(run.error?.message).toMatch(/did not pass verification \(key_binding\)\. Nothing was sent\./)
    expect(run.error?.kind).toBe('model_unavailable')
    expect(invokes()).toHaveLength(0)
  })

  it("says the device's clock is off when that is why nothing could be verified", async () => {
    install({ serverDateOffsetMs: 5 * 60_000 })
    verifier.answer = (request) => request.instances.map((instance) => ({ ...verifiedVerdictFor(request.chuteId, instance), verified: false, level: null, code: 'unavailable' as const, validUntil: null }))
    const run = await send()
    expect(run.error?.message).toMatch(/clock is off by about 5 minutes.*Nothing was sent\./)
    expect(invokes()).toHaveLength(0)
    install({ serverDateOffsetMs: 2_000 })
    resetInstances()
    const near = await send()
    expect(near.error?.message).toMatch(/Couldn't verify .* right now\. Nothing was sent\./)
    // The verifier's own `clock` code (NVIDIA's clock ahead of this device's) says so too.
    resetInstances()
    verifier.answer = (request) => request.instances.map((instance) => ({ ...verifiedVerdictFor(request.chuteId, instance), verified: false, level: null, code: 'clock' as const, validUntil: null }))
    const clock = await send()
    expect(clock.error?.message).toMatch(/^Your device's clock is off, so the model's attestation can't be checked\./)
  })

  it('takes only a verified instance when one of them fails, and prefers the strong level', async () => {
    install({}, 3)
    verifier.answer = (request) => request.instances.map((instance) => {
      const verdict = verifiedVerdictFor(request.chuteId, instance, instance.instanceId === 'inst-2' ? 'strong' : 'vm')
      return instance.instanceId === 'inst-0' ? { ...verdict, verified: false, level: null, code: 'measurement' as const, validUntil: null } : verdict
    })
    const run = await send()
    expect(run.done).toBe('echo: hello secret')
    expect(invokes()[0]!.headers['x-instance-id']).toBe('inst-2')
    expect(run.records[0]).toMatchObject({ level: 'strong', instance_id: 'inst-2' })
  })

  it('a listed key the verdict does not name fails verification and nothing is sent', async () => {
    install()
    // The verifier binds the listed key (its check I4): a verdict for another key does not count.
    verifier.answer = (request) => request.instances.map((instance) => ({ ...verifiedVerdictFor(request.chuteId, instance), e2ePubkey: 'another-key' }))
    const run = await send()
    expect(run.error?.message).toMatch(/Couldn't verify|did not pass/)
    expect(invokes()).toHaveLength(0)
  })

  it('fails over from an instance at capacity to another verified one, re-sealed with a fresh nonce', async () => {
    install({ instanceStatus: { 'inst-0': 429, 'inst-1': 429 } }, 3)
    const run = await send()
    expect(run.done).toBe('echo: hello secret')
    const used = invokes().map((call) => call.headers['x-instance-id'])
    expect(used.at(-1)).toBe('inst-2')
    expect(new Set(invokes().map((call) => call.headers['x-e2e-nonce'])).size).toBe(used.length)
  })

  it('fetches a fresh listing after a refused nonce', async () => {
    install({ refuseNonces: 1 })
    const run = await send()
    expect(run.done).toBe('echo: hello secret')
    expect(relay.calls.filter((call) => call.path.startsWith('/api/chat/e2e/instances/')).length).toBe(2)
  })

  it('reports a cut-off stream as incomplete with what arrived, and a repeated chunk as corrupt', async () => {
    install({ truncateAfter: 3 })
    const cut = await send()
    expect(cut.error?.kind).toBe('stream_incomplete')
    expect(cut.chunks.join('')).toBe('echo: hello')
    install({ duplicateChunk: 1 })
    const corrupt = await send()
    expect(corrupt.error?.kind).toBe('e2e_stream_corrupt')
    expect(corrupt.error?.message).toMatch(/couldn't be decrypted/)
  })

  it("shows the instance's sealed error detail, and the relay's fixed codes", async () => {
    install({ sealedError: 400 })
    const sealed = await send()
    expect(sealed.error).toMatchObject({ kind: 'context_too_long', message: expect.stringMatching(/maximum context length/) })
    install({ invokeStatus: { status: 402, body: { detail: { code: 'chutes_balance' } } } })
    const balance = await send()
    expect(balance.error?.kind).toBe('chutes_balance')
    expect(balance.error?.message).toMatch(/balance is too low/)
  })

  it('Stop aborts the stream and cancels the call on the server by its request id', async () => {
    install({ hang: true })
    const controller = new AbortController()
    const running = send({ signal: controller.signal, onChunk: () => controller.abort() })
    const run = await running
    expect(run.error?.kind).toBe('aborted')
    await vi.waitFor(() => expect(relay.cancels).toHaveLength(1))
    expect(relay.cancels[0]).toBe(invokes()[0]!.headers['x-chat-request-id'])
  })

  it('Stop before the relay answered still cancels the call on the server, and fails over to nothing', async () => {
    install({ invokeDelayMs: 2_500 })
    const controller = new AbortController()
    const title = api.generateTitle('stop me', controller.signal)
    await vi.waitFor(() => expect(invokes()).toHaveLength(0))
    await new Promise((resolve) => setTimeout(resolve, 100))
    controller.abort()
    await expect(title).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(relay.cancels.length).toBeGreaterThan(0))
    // The id the cancel names is the request's own (recorded once the delayed request got through).
    await vi.waitFor(() => expect(invokes()).toHaveLength(1), { timeout: 4_000 })
    expect(relay.cancels[0]).toBe(invokes()[0]!.headers['x-chat-request-id'])
    expect(invokes()).toHaveLength(1)
  })

  it('sign-out stops a running call without failing it over to another instance', async () => {
    install({ invokeDelayMs: 1_500 })
    const running = send()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await api.cancelRunningCalls(500)
    const run = await running
    expect(run.error?.kind).toBe('aborted')
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    expect(invokes()).toHaveLength(1)
    expect(relay.cancels.length).toBeGreaterThan(0)
    api.resumeRelayCalls()
  })

  it('sign-out during a title stops the title loop: no other title model is tried, and no new call starts', async () => {
    install({ invokeDelayMs: 1_500 })
    const title = api.generateTitle('signing out').then(() => null, (error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await api.cancelRunningCalls(300)
    expect(await title).toMatchObject({ name: 'AbortError' })
    // A call that would start now is refused before anything is sent, until the session is cleared.
    const late = await send()
    expect(late.error?.kind).toBe('aborted')
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    expect(invokes()).toHaveLength(1)
    api.resumeRelayCalls()
  })

  it('runs the image tool on the E2E transport and merges the rounds', async () => {
    install({
      script: (_body, round) => round === 1
        ? [
            { choices: [{ index: 0, delta: { reasoning_content: 'plan' }, finish_reason: null }] },
            { choices: [{ index: 0, delta: { content: 'Drawing.', tool_calls: [{ index: 0, id: 'c1', function: { name: 'generate_image', arguments: '{"prompt":' } }] }, finish_reason: null }] },
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a cat"}' } }] }, finish_reason: 'tool_calls' }] },
            '[DONE]',
          ]
        : [{ choices: [{ index: 0, delta: { content: 'Here it is.' }, finish_reason: 'stop' }] }, '[DONE]'],
    })
    const run = await send({ tools: { generate_image: true } })
    expect(run.error).toBeNull()
    expect(run.images).toHaveLength(1)
    expect(run.images[0]).toMatchObject({ mime: 'image/png', model: 'z-image-turbo', prompt: 'a cat', width: 1, height: 1 })
    expect(run.tools.map((t) => t.status)).toEqual(['running', 'done'])
    expect(run.done).toBe('<think>plan</think>Drawing.\n\nHere it is.')
    const chat = invokes()
    expect(chat).toHaveLength(2)
    expect((chat[1]!.body!.messages as Array<{ role: string }>).map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    const image = imageRelay.calls.find((call) => call.path === '/api/chat/e2e/invoke')!
    expect(image.headers).toMatchObject({ 'x-e2e-path': '/generate', 'x-e2e-stream': 'false' })
    expect(image.body).toMatchObject({ prompt: 'a cat', width: 1024, height: 1024 })
  })

  it('never sends a TEE model in plaintext: a TEE model the bundle lacks, or an unreadable catalog, is refused', async () => {
    install()
    catalog = { models: [{ id: 'other/new-TEE', confidential_compute: true }] }
    const unknownTee = await send({ model: 'other/new-TEE' })
    expect(unknownTee.error?.message).toMatch(/can't run end-to-end encrypted/)
    api.clearModelCache?.()
    catalog = null
    const noCatalog = await send({ model: 'plain/model' })
    expect(noCatalog.error?.message).toMatch(/Couldn't load the model list/)
    expect(wire.some(({ url }) => url.includes('/messages/send'))).toBe(false)
  })

  it('a model the catalog lists as not TEE stays on the server path', async () => {
    install()
    const run = await send({ model: 'plain/model' })
    expect(run.done).toBe('plain path')
    expect(invokes()).toHaveLength(0)
  })

  it('titles, image mode and summaries go end to end encrypted too', async () => {
    install({
      script: (body) => body.response_format
        ? [{ choices: [{ index: 0, delta: { content: JSON.stringify({ summary: 'They talked about cats.', key_entities: ['cats'], open_threads: [] }) }, finish_reason: 'stop' }] }, '[DONE]']
        : [{ choices: [{ index: 0, delta: { content: '"Cats In Space."' }, finish_reason: 'stop' }] }, '[DONE]'],
    })
    // The title models are gemma: route their chutes to this relay too.
    verifyAll()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      wire.push({ url, body: init.body })
      const path = new URL(url, 'http://chat.test').pathname
      if (path === '/api/chat/models') return new Response(JSON.stringify(catalog), { status: 200 })
      if (path === '/api/chat/models/images') return new Response(JSON.stringify({ models: [], defaults: {} }), { status: 200 })
      const headers = new Headers(init.headers)
      if (headers.get('X-Chute-Id') === IMAGE_CHUTE || path.endsWith(IMAGE_CHUTE)) return imageRelay.fetch(input, init)
      // Every LLM chute answers from the same instances in this test.
      const rewritten = path.startsWith('/api/chat/e2e/instances/') ? `/api/chat/e2e/instances/${CHUTE}` : url
      return relay.fetch(rewritten, init)
    }))
    expect(await api.generateTitle('cats in space please')).toBe('Cats In Space')
    const titleCall = invokes().at(-1)!
    expect(titleCall.headers['x-e2e-stream']).toBe('false')
    expect(titleCall.body).toMatchObject({ model: 'google/gemma-4-26B-A4B-it-TEE', max_tokens: 64, chat_template_kwargs: { enable_thinking: false, thinking: false } })

    const image = await api.generateImage({ model: 'z-image-turbo', prompt: 'a red square' })
    expect(image).toMatchObject({ mime: 'image/png', model: 'z-image-turbo', e2e: expect.objectContaining({ chute_id: IMAGE_CHUTE }) })

    await expect(api.summarizeChatNow({ chatId: 'chat-1', messageHistory: [{ id: 'a', role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ status: 409 })
    const summary = await api.summarizeChatNow({
      chatId: 'chat-1',
      messageHistory: [
        { id: 'a', role: 'user', content: 'cats in space please' },
        { id: 'b', role: 'assistant', content: 'Sure, cats.' },
        { id: 'c', role: 'user', content: 'more' },
      ],
    })
    expect(summary.generated_summary).toMatchObject({ text: expect.stringContaining('They talked about cats.') })
    const summaryCall = invokes().at(-1)!
    expect(summaryCall.body).toMatchObject({ model: 'Qwen/Qwen3.6-27B-TEE', stream: true, response_format: expect.objectContaining({ type: 'json_schema' }) })
    noPlaintextOnTheWire('cats in space')
    noPlaintextOnTheWire('a red square')
  })
})

describe('with E2E inference off', () => {
  it('everything stays on the server path', async () => {
    install()
    auth.updateUser({ id: 'u', chutes_user_id: 'u', chutes_connected: true, has_encryption_pin: true, is_active: true })
    const run = await send()
    expect(run.done).toBe('plain path')
    expect(invokes()).toHaveLength(0)
  })
})
