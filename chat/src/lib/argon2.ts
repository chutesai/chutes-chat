import { ARGON2_WORKER_READY, argon2idBytes, type Argon2Params, type Argon2Request, type Argon2Response } from './argon2-derive'

/**
 * Argon2id off the main thread. Each derivation runs in a fresh dedicated
 * module worker (lib/argon2-worker.ts, bundled by Vite and served from
 * this origin, so `worker-src 'self'` covers it and its own script
 * response carries the static CSP with 'wasm-unsafe-eval'); the worker is
 * terminated afterwards, which drops its WebAssembly memory and every copy
 * of the key material in it. The page keeps painting while a 64 MiB × 3
 * derivation runs (about a second on a phone).
 *
 * The main thread runs it instead only when the worker can't be started:
 * no Worker support, the constructor throws, or the script fails to load
 * before the worker says it's ready. A derivation that fails inside a
 * running worker is an error, never silently retried here.
 */

/** How long a started worker may take to load before the main thread does the work. */
const WORKER_START_TIMEOUT_MS = 15_000

let nextRequestId = 1

/** Which path the last derivation took (diagnostics and tests). */
export let lastArgon2Path: 'worker' | 'main-thread' | null = null

function startWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null
  try {
    return new Worker(new URL('./argon2-worker.ts', import.meta.url), { type: 'module', name: 'argon2id' })
  } catch (err) {
    console.warn('Argon2 worker unavailable; deriving on the main thread.', err)
    return null
  }
}

function onMainThread(password: Uint8Array, salt: Uint8Array, params: Argon2Params, hashLength: number): Promise<Uint8Array> {
  lastArgon2Path = 'main-thread'
  return argon2idBytes(password, salt, params, hashLength)
}

/** Argon2id(password, salt) with `params` (already validated by lib/pin-kdf.ts). */
export async function deriveArgon2id(
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2Params,
  hashLength: number,
): Promise<Uint8Array> {
  const worker = startWorker()
  if (!worker) return onMainThread(password, salt, params, hashLength)
  const id = nextRequestId++
  // starting: waiting for the worker's ready message; running: the request
  // is in the worker; fallback: the main thread took over.
  let state: 'starting' | 'running' | 'fallback' = 'starting'
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const fallBack = (reason: unknown) => {
        if (state !== 'starting') return
        state = 'fallback'
        clearTimeout(startTimer)
        console.warn('Argon2 worker failed to start; deriving on the main thread.', reason)
        onMainThread(password, salt, params, hashLength).then(resolve, reject)
      }
      const startTimer = setTimeout(() => fallBack('timed out'), WORKER_START_TIMEOUT_MS)
      worker.onmessage = (event: MessageEvent<Argon2Response | typeof ARGON2_WORKER_READY>) => {
        if (event.data === ARGON2_WORKER_READY) {
          if (state !== 'starting') return
          state = 'running'
          clearTimeout(startTimer)
          lastArgon2Path = 'worker'
          // Structured clone: the worker gets (and wipes) its own copy.
          const request: Argon2Request = { id, password, salt, params, hashLength }
          worker.postMessage(request)
          return
        }
        const response = event.data
        if (state !== 'running' || response?.id !== id) return
        if (response.ok) resolve(response.key)
        else reject(new Error(`Key derivation failed: ${response.error}`))
      }
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault()
        if (state === 'starting') fallBack(event.message || 'the worker script did not load')
        else if (state === 'running') reject(new Error(`Key derivation failed: ${event.message || 'worker error'}`))
      }
      worker.onmessageerror = () => {
        if (state === 'running') reject(new Error('Key derivation failed: unreadable worker message'))
      }
    })
  } finally {
    worker.terminate()
  }
}
