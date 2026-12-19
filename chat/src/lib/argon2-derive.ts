import { argon2id } from 'hash-wasm'

/**
 * One Argon2id derivation through hash-wasm, shared by the dedicated
 * worker (lib/argon2-worker.ts) and the main-thread fallback
 * (lib/argon2.ts). The parameters are validated by the caller
 * (lib/pin-kdf.ts); this module only runs them.
 */

export interface Argon2Params {
  /** Memory, KiB. */
  m: number
  /** Iterations (passes). */
  t: number
  /** Parallelism (lanes). */
  p: number
}

export interface Argon2Request {
  id: number
  password: Uint8Array
  salt: Uint8Array
  params: Argon2Params
  hashLength: number
}

export type Argon2Response =
  | { id: number; ok: true; key: Uint8Array }
  | { id: number; ok: false; error: string }

/** The worker's first message: it loaded and listens. */
export const ARGON2_WORKER_READY = 'argon2-worker-ready'

export async function argon2idBytes(
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2Params,
  hashLength: number,
): Promise<Uint8Array> {
  return argon2id({
    password,
    salt,
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength,
    outputType: 'binary',
  })
}

/** Run a request (worker side); the request's password copy is wiped. */
export async function handleArgon2Request(request: Argon2Request): Promise<Argon2Response> {
  try {
    const key = await argon2idBytes(request.password, request.salt, request.params, request.hashLength)
    return { id: request.id, ok: true, key }
  } catch (err) {
    return { id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    request.password.fill(0)
  }
}
