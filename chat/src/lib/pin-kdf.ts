/**
 * Versioned PIN KDF parameters. The derivation itself lives in
 * lib/session-key.ts; this module describes the parameters, so the KDF and
 * the strength meter (lib/pin-strength.ts) agree on the cost of one guess.
 *
 * Tuning: Argon2id through hash-wasm, single lane (WebAssembly has no
 * threads here), 64 MiB, 3 passes (RFC 9106's second recommended option).
 * Measured in Chromium: ~150 ms on a fast desktop, ~0.6 s at 4x and ~1.0 s
 * at 6x CPU throttling; Argon2 is memory-bound, so a mid-range phone is
 * estimated at 1.2–2 s, inside the ~2 s budget. Raising `m` or `t` slows
 * every unlock and setup on every device; lowering them weakens every PIN
 * against offline guessing.
 */

/** `users.pin_kdf`: what POST /auth/encryption-pin/set stores and verify-data/status return. */
export interface PinKdfParams {
  alg: 'argon2id'
  /** Memory, KiB. */
  m: number
  /** Iterations (passes). */
  t: number
  /** Parallelism (lanes). */
  p: number
  /** Format version of this object. */
  v: 1
}

/** Parameters every new PIN is set with. */
export const DEFAULT_PIN_KDF: PinKdfParams = { alg: 'argon2id', m: 65536, t: 3, p: 1, v: 1 }

/**
 * Bounds the browser accepts from the server. Below them a PIN would be
 * cheap to guess offline; above them the derivation could exhaust a
 * phone's memory or take minutes.
 */
export const PIN_KDF_BOUNDS = {
  m: { min: 19456, max: 262144 },
  t: { min: 1, max: 10 },
  p: { min: 1, max: 4 },
} as const

export class UnsupportedPinKdfError extends Error {
  constructor(detail: string) {
    super(`This account's PIN settings aren't supported by this app (${detail}).`)
    this.name = 'UnsupportedPinKdfError'
  }
}

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)

/** The parameters, checked (UnsupportedPinKdfError otherwise). */
export function validatePinKdf(raw: unknown): PinKdfParams {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UnsupportedPinKdfError('not an object')
  const value = raw as Record<string, unknown>
  if (value.alg !== 'argon2id') throw new UnsupportedPinKdfError(`algorithm ${String(value.alg)}`)
  if (value.v !== 1) throw new UnsupportedPinKdfError(`version ${String(value.v)}`)
  for (const key of ['m', 't', 'p'] as const) {
    const n = value[key]
    const { min, max } = PIN_KDF_BOUNDS[key]
    if (!isInt(n) || n < min || n > max) throw new UnsupportedPinKdfError(`${key}=${String(n)}`)
  }
  // Argon2 needs at least 8 KiB per lane.
  if ((value.m as number) < 8 * (value.p as number)) throw new UnsupportedPinKdfError('memory below 8 KiB per lane')
  return { alg: 'argon2id', m: value.m as number, t: value.t as number, p: value.p as number, v: 1 }
}

/** `pin_kdf` from an API response: the validated parameters, or null when absent (legacy PBKDF2 account). */
export function pinKdfFromResponse(raw: unknown): PinKdfParams | null {
  if (raw === null || raw === undefined) return null
  return validatePinKdf(raw)
}
