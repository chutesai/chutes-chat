/**
 * A stand-in for our relay and Chutes' E2E instances in unit tests: `fetch` answering `/api/chat/e2e/instances/*`,
 * `/api/chat/e2e/invoke` and `/api/chat/messages/cancel` the way the backend and an instance do (E2E v1 for real: the
 * request is opened with the instance's secret key, the answer sealed to the request's response key). Behaviour
 * switches mirror e2ee-proxy's stub. Test-only.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { b64decode, b64encode, concat, gunzip, gzip, utf8 } from '../bytes'
import { mlkemDecaps, mlkemEncaps, mlkemKeypair } from '../mlkem'
import { deriveKey, INFO_REQUEST, INFO_RESPONSE, INFO_STREAM, open } from '../v1'

export interface FakeInstance {
  instanceId: string
  publicKey: Uint8Array
  secretKey: Uint8Array
  nonces: Set<string>
}

export interface Behaviour {
  /** Status per instance id for invokes (429 → instance_capacity, 404 → instance_gone). */
  instanceStatus?: Record<string, number>
  /** Refuse the next N invokes' nonces. */
  refuseNonces?: number
  listingStatus?: number
  /** Answer each chat completion with these events (`data:` payloads) instead of the echo. */
  script?: (body: Record<string, unknown>, round: number) => Array<Record<string, unknown> | '[DONE]'>
  /** Stop the stream after N sealed chunks. */
  truncateAfter?: number
  /** Send sealed chunk N twice. */
  duplicateChunk?: number
  /** Keep the stream open after the first chunks (for Stop tests). */
  hang?: boolean
  /** The image cord's answer bytes. */
  image?: Uint8Array
  /** A sealed error detail with this status. */
  sealedError?: number
  invokeStatus?: { status: number; body: unknown }
  /** The listing's Date header, this far from the test's clock (ms). */
  serverDateOffsetMs?: number
  /** Wait this long before answering an invoke (its headers), unless the fetch is aborted. */
  invokeDelayMs?: number
}

export interface Recorded {
  path: string
  headers: Record<string, string>
  body?: Record<string, unknown>
}

const PNG_1x1 = b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC')

export function createFakeRelay(options: { chuteId: string; instances?: number; behaviour?: Behaviour } = { chuteId: 'chute' }) {
  const behaviour: Behaviour = options.behaviour ?? {}
  const instances = new Map<string, FakeInstance>()
  for (let i = 0; i < (options.instances ?? 2); i += 1) {
    const { publicKey, secretKey } = mlkemKeypair()
    const instanceId = `inst-${i}`
    instances.set(instanceId, { instanceId, publicKey, secretKey, nonces: new Set() })
  }
  const calls: Recorded[] = []
  const cancels: string[] = []
  let rounds = 0
  let nonceCounter = 0

  const sealStream = async (responsePk: Uint8Array, events: Array<Record<string, unknown> | '[DONE]'>, signal?: AbortSignal | null) => {
    const { ciphertext, sharedSecret } = mlkemEncaps(responsePk)
    const key = await deriveKey(sharedSecret, ciphertext, INFO_STREAM)
    const lines: string[] = [': keepalive\n\n', `data: ${JSON.stringify({ e2e_init: b64encode(ciphertext) })}\n\n`]
    events.forEach((event, index) => {
      if (behaviour.truncateAfter !== undefined && index >= behaviour.truncateAfter) return
      const plaintext = event === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(event)}\n\n`
      const nonce = crypto.getRandomValues(new Uint8Array(12))
      const line = `data: ${JSON.stringify({ e2e: b64encode(concat(nonce, chacha20poly1305(key, nonce).encrypt(utf8(plaintext)))) })}\n\n`
      lines.push(line)
      // The API's plaintext usage line, which the browser ignores.
      lines.push('data: {"usage": {"prompt_tokens": 1}}\n\n')
      if (behaviour.duplicateChunk === index) lines.push(line)
    })
    const hang = behaviour.hang
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const line of lines) controller.enqueue(utf8(line))
        if (!hang) {
          controller.close()
          return
        }
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
        try { controller.error(new DOMException('aborted', 'AbortError')) } catch { /* closed */ }
      },
    })
  }

  const sealBlob = async (responsePk: Uint8Array, plaintext: Uint8Array) => {
    const { ciphertext, sharedSecret } = mlkemEncaps(responsePk)
    const key = await deriveKey(sharedSecret, ciphertext, INFO_RESPONSE)
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    return concat(ciphertext, nonce, chacha20poly1305(key, nonce).encrypt(await gzip(plaintext)))
  }

  const echo = (body: Record<string, unknown>): Array<Record<string, unknown> | '[DONE]'> => {
    const messages = (body.messages as Array<{ role: string; content: unknown }>) ?? []
    const last = [...messages].reverse().find((m) => m.role === 'user')
    const text = `echo: ${typeof last?.content === 'string' ? last.content : 'parts'}`
    const words = text.split(' ')
    return [
      { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: { prompt_tokens: 3 } },
      ...words.map((word, i) => ({ choices: [{ index: 0, delta: { content: i ? ` ${word}` : word }, finish_reason: null }], usage: { prompt_tokens: 3 } })),
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: words.length } },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: words.length } },
      '[DONE]',
    ]
  }

  const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } })

  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://chat.test')
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    if (url.pathname === `/api/chat/e2e/instances/${options.chuteId}`) {
      calls.push({ path: url.pathname, headers })
      if (behaviour.listingStatus) return json(behaviour.listingStatus, { detail: { code: behaviour.listingStatus === 404 ? 'no_instances' : 'upstream_error' } })
      return json(200, {
        instances: [...instances.values()].map((instance) => {
          const nonces = Array.from({ length: 3 }, () => `nonce-${(nonceCounter += 1).toString().padStart(8, '0')}`)
          for (const nonce of nonces) instance.nonces.add(nonce)
          return { instance_id: instance.instanceId, e2e_pubkey: b64encode(instance.publicKey), nonces, config_id: 'cfg', version: 'v1' }
        }),
        nonce_expires_in: 60,
      }, behaviour.serverDateOffsetMs !== undefined ? { Date: new Date(Date.now() + behaviour.serverDateOffsetMs).toUTCString() } : {})
    }
    if (url.pathname === '/api/chat/messages/cancel') {
      cancels.push(JSON.parse(String(init.body)).request_id)
      return new Response(null, { status: 204 })
    }
    if (url.pathname !== '/api/chat/e2e/invoke') return json(404, { detail: 'Not Found' })
    if (behaviour.invokeDelayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, behaviour.invokeDelayMs)
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new DOMException('aborted', 'AbortError'))
        }, { once: true })
      })
    }
    const instance = instances.get(headers['x-instance-id'] ?? '')
    const blob = new Uint8Array(init.body as ArrayBuffer)
    if (!instance) return json(404, { detail: { code: 'instance_gone' } })
    const nonce = headers['x-e2e-nonce'] ?? ''
    if (behaviour.refuseNonces && behaviour.refuseNonces > 0) {
      behaviour.refuseNonces -= 1
      calls.push({ path: url.pathname, headers })
      return json(403, { detail: { code: 'nonce_invalid' } })
    }
    if (!instance.nonces.delete(nonce)) return json(403, { detail: { code: 'nonce_invalid' } })
    // Open as the instance: ML-KEM with the instance's secret key.
    const ct = blob.subarray(0, 1088)
    const shared = mlkemDecaps(ct, instance.secretKey)
    const key = await deriveKey(shared, ct, INFO_REQUEST)
    const body = JSON.parse(new TextDecoder().decode(await gunzip(open(key, blob.subarray(1088))))) as Record<string, unknown>
    const responsePk = b64decode(String(body.e2e_response_pk))
    delete body.e2e_response_pk
    calls.push({ path: url.pathname, headers, body })
    const status = behaviour.instanceStatus?.[instance.instanceId]
    if (status) return json(status, { detail: { code: status === 429 ? 'instance_capacity' : 'instance_gone' } })
    if (behaviour.invokeStatus) return json(behaviour.invokeStatus.status, behaviour.invokeStatus.body)
    if (behaviour.sealedError) {
      const sealed = await sealBlob(responsePk, utf8(JSON.stringify({ detail: 'This model’s maximum context length is 16384 tokens' })))
      return json(behaviour.sealedError, { detail: { code: 'sealed', blob: b64encode(sealed) } })
    }
    const path = headers['x-e2e-path']
    if (path === '/generate' || path === '/edit') {
      return new Response(await sealBlob(responsePk, behaviour.image ?? PNG_1x1) as BodyInit, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }
    rounds += 1
    const events = behaviour.script ? behaviour.script(body, rounds) : echo(body)
    if (headers['x-e2e-stream'] === 'true') {
      return new Response(await sealStream(responsePk, events, init.signal), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    // A non-stream answer: assemble the completion from the script's events.
    let content = ''
    let finish = 'stop'
    for (const event of events) {
      if (event === '[DONE]') continue
      const choice = (event.choices as Array<{ delta?: { content?: string }; finish_reason?: string | null }>)[0]
      if (choice?.delta?.content) content += choice.delta.content
      if (choice?.finish_reason) finish = choice.finish_reason
    }
    const answer = { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }], usage: {} }
    return new Response(await sealBlob(responsePk, utf8(JSON.stringify(answer))) as BodyInit, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
  }

  return { fetch: fetchImpl, instances, calls, cancels, behaviour }
}

export function verifiedVerdictFor(chuteId: string, instance: { instanceId: string; e2ePubkey: string; configId: string | null; version: string | null }, level: 'strong' | 'vm' = 'vm') {
  const now = Date.now()
  return {
    chuteId,
    instanceId: instance.instanceId,
    e2ePubkey: instance.e2ePubkey,
    configId: instance.configId,
    version: instance.version,
    verified: true,
    level,
    code: 'ok' as const,
    reason: 'test',
    validUntil: now + 600_000,
    verifiedAt: now,
    bucket: Math.floor(now / 300_000),
    evidenceFetchedAt: now,
    evidenceSha256: 'a'.repeat(64),
    measurement: { name: 'test row', version: '1.5.0' },
    layout: level === 'strong' ? ('bound' as const) : ('unbound' as const),
    tcbStatus: 'UpToDate',
    gpuMode: 'nvle',
    gpuScope: null,
    sharedVm: null,
    gpus: { attested: 1, total: 8 },
    workload: null,
    imageDigestPinned: false,
    checks: null,
    measurementListSha256: null,
    imageDigestsSha256: null,
    verifier: 'test',
  }
}
