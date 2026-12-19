/**
 * Argon2id in a dedicated worker (lib/argon2.ts): the worker protocol, the
 * known-answer vector through the worker path, and the main-thread
 * fallback when the worker can't start. jsdom has no Worker, so a fake one
 * runs the real worker-side handler (lib/argon2-derive.ts) in-process.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ARGON2_WORKER_READY, handleArgon2Request, type Argon2Request } from './argon2-derive'
import { DEFAULT_PIN_KDF } from './pin-kdf'

const PASSWORD = () => new TextEncoder().encode('chutes-user-123:4821')
const SALT = () => Uint8Array.from({ length: 16 }, (_, i) => i)
const LIGHT = { m: 19456, t: 2, p: 1 }
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

type Mode = 'ok' | 'load-error' | 'throw' | 'runtime-error'

function installFakeWorker(mode: Mode) {
  const created: FakeWorker[] = []
  class FakeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null
    onerror: ((e: ErrorEvent) => void) | null = null
    onmessageerror: (() => void) | null = null
    terminated = false
    requests: Argon2Request[] = []
    constructor(public url: URL, public options: WorkerOptions) {
      if (mode === 'throw') throw new DOMException('blocked', 'SecurityError')
      created.push(this)
      setTimeout(() => {
        if (mode === 'load-error') this.onerror?.(new ErrorEvent('error', { message: 'Failed to load worker script' }))
        else this.onmessage?.(new MessageEvent('message', { data: ARGON2_WORKER_READY }))
      }, 0)
    }
    postMessage(request: Argon2Request) {
      // What structured cloning does: the worker gets its own copy.
      const copy = { ...request, password: request.password.slice(), salt: request.salt.slice() }
      this.requests.push(copy)
      if (mode === 'runtime-error') {
        setTimeout(() => this.onerror?.(new ErrorEvent('error', { message: 'out of memory' })), 0)
        return
      }
      void handleArgon2Request(copy).then((data) => this.onmessage?.(new MessageEvent('message', { data })))
    }
    terminate() {
      this.terminated = true
    }
  }
  vi.stubGlobal('Worker', FakeWorker)
  return created
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('deriveArgon2id', () => {
  it('derives in a worker, which is terminated afterwards and wipes its copy of the password', async () => {
    const workers = installFakeWorker('ok')
    const argon2 = await import('./argon2')
    const key = await argon2.deriveArgon2id(PASSWORD(), SALT(), LIGHT, 32)
    expect(b64(key)).toBe('PcKjBdb5/F1SosTM1N6nPOe+Q7oRlIKBgFZXtabjGfI=')
    expect(argon2.lastArgon2Path).toBe('worker')
    expect(workers).toHaveLength(1)
    expect(workers[0].terminated).toBe(true)
    expect(workers[0].options).toMatchObject({ type: 'module' })
    expect(workers[0].requests[0].password.every((b) => b === 0)).toBe(true)
  })

  it('matches the known-answer vector at the default parameters through the worker', async () => {
    installFakeWorker('ok')
    const { deriveArgon2id } = await import('./argon2')
    const key = await deriveArgon2id(PASSWORD(), SALT(), DEFAULT_PIN_KDF, 32)
    expect(b64(key)).toBe('/VojYb0f0mDecrALNOoBIFUsSUavQNC5L5SuikSZUYg=')
  })

  it('falls back to the main thread when the Worker constructor throws', async () => {
    installFakeWorker('throw')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const argon2 = await import('./argon2')
    const key = await argon2.deriveArgon2id(PASSWORD(), SALT(), LIGHT, 32)
    expect(b64(key)).toBe('PcKjBdb5/F1SosTM1N6nPOe+Q7oRlIKBgFZXtabjGfI=')
    expect(argon2.lastArgon2Path).toBe('main-thread')
  })

  it('falls back to the main thread when the worker script fails to load', async () => {
    const workers = installFakeWorker('load-error')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const argon2 = await import('./argon2')
    const key = await argon2.deriveArgon2id(PASSWORD(), SALT(), LIGHT, 32)
    expect(b64(key)).toBe('PcKjBdb5/F1SosTM1N6nPOe+Q7oRlIKBgFZXtabjGfI=')
    expect(argon2.lastArgon2Path).toBe('main-thread')
    expect(workers[0].terminated).toBe(true)
  })

  it('reports a failure inside a running worker instead of retrying on the main thread', async () => {
    const workers = installFakeWorker('runtime-error')
    const argon2 = await import('./argon2')
    await expect(argon2.deriveArgon2id(PASSWORD(), SALT(), LIGHT, 32)).rejects.toThrow(/Key derivation failed: out of memory/)
    expect(workers[0].terminated).toBe(true)
  })

  it('runs on the main thread where there is no Worker (jsdom, old browsers)', async () => {
    vi.stubGlobal('Worker', undefined)
    const argon2 = await import('./argon2')
    const key = await argon2.deriveArgon2id(PASSWORD(), SALT(), LIGHT, 32)
    expect(b64(key)).toBe('PcKjBdb5/F1SosTM1N6nPOe+Q7oRlIKBgFZXtabjGfI=')
    expect(argon2.lastArgon2Path).toBe('main-thread')
  })
})
