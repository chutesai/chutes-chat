/**
 * EncryptionService unit tests (v2 key handling, the no-fallback guarantees
 * and a known-answer vector for the full key chain).
 *
 * These tests use real WebCrypto; only `@/lib/api` and `@/lib/auth` are
 * mocked, so the logic runs against the real KDF + AES-GCM round-trip.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('@/lib/api', async () => {
  // Hand-rolled mock that lets each test set the in-memory bundle.
  const state: {
    bundle: any | null
    enrollCalls: number
    rotateCalls: number
    deleteCalls: number
    raiseConflictOnEnroll: any | null
    raiseConflictOnRotate: any | null
  } = {
    bundle: null,
    enrollCalls: 0,
    rotateCalls: 0,
    deleteCalls: 0,
    raiseConflictOnEnroll: null,
    raiseConflictOnRotate: null,
  }
  class WrappedDekConflictError extends Error {
    constructor(public readonly kind: 'already_enrolled' | 'stale_rotation', public readonly current: any) {
      super(`${kind} (test)`)
      this.name = 'WrappedDekConflictError'
    }
  }
  return {
    WrappedDekConflictError,
    __state: state,
    __resetState: () => {
      state.bundle = null
      state.enrollCalls = 0
      state.rotateCalls = 0
      state.deleteCalls = 0
      state.raiseConflictOnEnroll = null
      state.raiseConflictOnRotate = null
    },
    getWrappedDek: vi.fn(async () => state.bundle),
    enrollWrappedDek: vi.fn(async (bundle: any) => {
      state.enrollCalls += 1
      if (state.raiseConflictOnEnroll) {
        const current = state.raiseConflictOnEnroll
        state.raiseConflictOnEnroll = null
        throw new WrappedDekConflictError('already_enrolled', current)
      }
      state.bundle = { ...bundle, fingerprint: 'fp-' + state.enrollCalls }
    }),
    rotateWrappedDek: vi.fn(async (bundle: any, _stepUpToken: string) => {
      state.rotateCalls += 1
      if (state.raiseConflictOnRotate) {
        const current = state.raiseConflictOnRotate
        state.raiseConflictOnRotate = null
        throw new WrappedDekConflictError('stale_rotation', current)
      }
      state.bundle = { ...bundle, fingerprint: 'fp-rot-' + state.rotateCalls }
    }),
    deleteWrappedDek: vi.fn(async (_stepUpToken: string) => {
      state.deleteCalls += 1
      state.bundle = null
    }),
  }
})

vi.mock('@/lib/auth', () => {
  const handlers: Array<() => void> = []
  return {
    SESSION_KEY_STORAGE_KEY: 'chutes_chat_session_key',
    auth: {
      onAuthCleared: (handler: () => void) => {
        handlers.push(handler)
        return () => {}
      },
      clearAuth: () => {
        for (const h of handlers) h()
      },
      __handlers: handlers,
    },
  }
})

import {
  Aad,
  ENC_VERSION,
  EncryptionLockedError,
  EncryptionService,
  LEGACY_ENC_VERSION,
  UnsupportedEncryptionVersionError,
  associatedDataString,
} from './encryption'
import { v2KeyMaterial } from './encryption-bootstrap'
import * as apiMock from './api'
import { auth } from './auth'

const apiState = (apiMock as any).__state
const resetApiState = (apiMock as any).__resetState

beforeEach(() => {
  resetApiState()
  // Ensure the cached DEK is empty between tests so each enroll is
  // exercised end-to-end.
  EncryptionService.clearCachedDek()
})

afterEach(() => {
  EncryptionService.clearCachedDek()
})

describe('EncryptionService.encryptMessage round-trip', () => {
  test('encryptMessageV2 + decryptMessageV2 round-trip preserves plaintext', async () => {
    const dek = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    )
    const plaintext = 'Hello world — chutes-chat v2 round trip'
    const enc = await EncryptionService.encryptMessageV2(plaintext, dek)
    expect(enc.encryptedContent).toBeTruthy()
    expect(enc.iv).toBeTruthy()
    expect(enc.salt).toBe('') // v2 doesn't use per-message salt
    const decrypted = await EncryptionService.decryptMessageV2(enc.encryptedContent, enc.iv, dek)
    expect(decrypted).toBe(plaintext)
  })

  test('encryptMessageV2 produces unique IVs across calls', async () => {
    const dek = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    )
    const a = await EncryptionService.encryptMessageV2('same text', dek)
    const b = await EncryptionService.encryptMessageV2('same text', dek)
    expect(a.iv).not.toBe(b.iv)
    expect(a.encryptedContent).not.toBe(b.encryptedContent)
  })

  test('wrong DEK on decrypt raises (AES-GCM integrity catch)', async () => {
    const dek1 = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
    const dek2 = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
    const enc = await EncryptionService.encryptMessageV2('plaintext', dek1)
    await expect(
      EncryptionService.decryptMessageV2(enc.encryptedContent, enc.iv, dek2),
    ).rejects.toBeDefined()
  })
})

describe('EncryptionService.ensureV2Enrollment', () => {
  test('first-time enrollment caches a DEK and POSTs the wrapped bundle', async () => {
    const dek = await EncryptionService.ensureV2Enrollment('user-a', 'password-1')
    expect(dek).toBeDefined()
    expect(apiState.enrollCalls).toBe(1)
    expect(apiState.bundle).toBeTruthy()
    expect(EncryptionService.getCachedDek('user-a')).toBe(dek)
  })

  test('returning user unwraps the persisted bundle (no enroll call)', async () => {
    // Seed the API with a bundle "from a previous session" — but to
    // unwrap it deterministically we need to know the keyMaterial it
    // was wrapped with, so first run enrollment to populate the
    // bundle, then clear cache and re-enroll with the same keyMaterial.
    await EncryptionService.ensureV2Enrollment('user-a', 'shared-pw')
    expect(apiState.enrollCalls).toBe(1)
    EncryptionService.clearCachedDek()

    // Second enrollment with the same keyMaterial unwraps the persisted
    // bundle; no new enrollment POST.
    const dek = await EncryptionService.ensureV2Enrollment('user-a', 'shared-pw')
    expect(dek).toBeDefined()
    expect(apiState.enrollCalls).toBe(1) // unchanged
  })

  test('single-flight: two parallel calls share the same promise', async () => {
    const [dek1, dek2] = await Promise.all([
      EncryptionService.ensureV2Enrollment('user-a', 'pw'),
      EncryptionService.ensureV2Enrollment('user-a', 'pw'),
    ])
    expect(dek1).toBe(dek2)
    // Only one enrollment POST happened.
    expect(apiState.enrollCalls).toBe(1)
  })

  test('409 already_enrolled adopts the canonical bundle (does not overwrite)', async () => {
    // Pre-seed a bundle from "tab B" that won the race. Tab A about to
    // enroll will get a 409 and must adopt tab B's bundle.
    //
    // The canonical bundle is built the way `EncryptionService.wrapDek`
    // builds one (AES-GCM-encrypt(raw_dek, kek), packed IV‖CT), so
    // `unwrapDek` in the conflict branch can unwrap it and the adoption
    // path really runs.
    const winnerSalt = crypto.getRandomValues(new Uint8Array(16))
    const winnerKek = await EncryptionService.deriveKEK('shared-pw', winnerSalt, 100_000)
    const extractableDek = await EncryptionService.generateDek()
    const { wrapped: wrappedBytes } = await EncryptionService.wrapDek(extractableDek, winnerKek)
    const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
    const canonicalBundle = {
      wrapped_dek: toB64(wrappedBytes),
      dek_salt: toB64(winnerSalt),
      dek_iterations: 100_000,
      dek_kdf: 'pbkdf2-sha256-100000',
      fingerprint: 'fp-winner',
    }
    apiState.raiseConflictOnEnroll = canonicalBundle

    const dek = await EncryptionService.ensureV2Enrollment('user-a', 'shared-pw')
    // The returned DEK must come from unwrapping the canonical bundle,
    // i.e. carry the same bytes as `extractableDek`: a ciphertext made
    // with one handle decrypts with the other.
    const plaintext = 'race-condition-payload'
    const enc = await EncryptionService.encryptMessageV2(plaintext, dek)
    // Decrypt with the extractable DEK wrapped into the canonical bundle.
    const dec = await EncryptionService.decryptMessageV2(enc.encryptedContent, enc.iv, extractableDek)
    expect(dec).toBe(plaintext)
    // The conflict path didn't trigger another enrollment POST.
    expect(apiState.enrollCalls).toBe(1)
  })
})

describe('auth.onAuthCleared synchronous DEK wipe', () => {
  test('clearAuth invalidates the cached DEK', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    expect(EncryptionService.getCachedDek('user-a')).not.toBeNull()
    // Trigger the auth-cleared callback.
    ;(auth as any).clearAuth()
    expect(EncryptionService.getCachedDek('user-a')).toBeNull()
  })

  test('clearAuth during an in-flight enrollment stops the resolved promise from poisoning the global DEK slot', async () => {
    // Start a slow enrollment that hangs inside getWrappedDek so we can
    // fire clearAuth() while user A's enrollment is still in-flight.
    let resolveFirst!: () => void
    apiState.bundle = null
    ;(apiMock as any).getWrappedDek.mockImplementation(async () => {
      await new Promise<void>((resolve) => { resolveFirst = resolve })
      return null
    })
    const p1 = EncryptionService.ensureV2Enrollment('user-a', 'pw')

    // A same-tab user switch or a sign-out before p1 resolves.
    ;(auth as any).clearAuth()

    // Restore the default mock for any later calls.
    ;(apiMock as any).getWrappedDek.mockImplementation(async () => apiState.bundle)

    // Let the hung enrollment finish: it must reject as stale rather than
    // re-cache user A's DEK.
    resolveFirst()
    await expect(p1).rejects.toMatchObject({ name: 'StaleEnrollmentError' })

    // The slot is empty (scoped and unscoped reads). Without the epoch
    // guard, p1 would have run cacheDek('user-a', dek) after clearAuth
    // wiped the slot, and this would be non-null.
    expect(EncryptionService.getCachedDek()).toBeNull()
    expect(EncryptionService.getCachedDek('user-a')).toBeNull()
    // The stale promise also must not have written user A's bundle to the
    // server (it bailed before the enroll POST).
    expect(apiState.enrollCalls).toBe(0)
    expect(apiState.bundle).toBeNull()
  })

  test('clearAuth clears in-flight enrollment promises so a new user enrolls fresh', async () => {
    // Hang user A's enrollment, clear auth, then enroll a different user.
    let resolveFirst!: () => void
    apiState.bundle = null
    ;(apiMock as any).getWrappedDek.mockImplementation(async () => {
      await new Promise<void>((resolve) => { resolveFirst = resolve })
      return null
    })
    const p1 = EncryptionService.ensureV2Enrollment('user-a', 'pw')
    ;(auth as any).clearAuth()
    ;(apiMock as any).getWrappedDek.mockImplementation(async () => apiState.bundle)
    resolveFirst()
    await p1.catch(() => null)

    // user-b is a distinct account (its own server-side DEK namespace).
    // It must get a brand-new enrollment, not user A's abandoned promise.
    apiState.bundle = null
    const dek2 = await EncryptionService.ensureV2Enrollment('user-b', 'pw-2')
    expect(EncryptionService.getCachedDek('user-b')).toBe(dek2)
    expect(EncryptionService.getCachedDek('user-a')).toBeNull()
  })
})

describe('EncryptionService.rotateV2Wrapping', () => {
  test('no-op when user is not enrolled', async () => {
    await EncryptionService.rotateV2Wrapping('user-a', 'old-pw', 'new-pw', 'step-up-token')
    expect(apiState.rotateCalls).toBe(0)
  })

  test('409 stale_rotation propagates WrappedDekConflictError to the caller', async () => {
    // `rotateV2Wrapping` calls `api.rotateWrappedDek(...)` without a
    // try/catch: if the server returns 409 with the canonical bundle, the
    // `WrappedDekConflictError` thrown by the API layer propagates out.
    // The caller is responsible for either retrying with the fresh
    // fingerprint or surfacing the conflict to the user.
    await EncryptionService.ensureV2Enrollment('user-a', 'old-pw')
    expect(apiState.bundle).toBeTruthy()

    apiState.raiseConflictOnRotate = {
      wrapped_dek: 'unused',
      dek_salt: 'unused',
      dek_iterations: 100_000,
      dek_kdf: 'pbkdf2-sha256-100000',
      fingerprint: 'fp-canonical',
    }
    await expect(
      EncryptionService.rotateV2Wrapping('user-a', 'old-pw', 'new-pw', 'step-up-token'),
    ).rejects.toMatchObject({ name: 'WrappedDekConflictError', kind: 'stale_rotation' })
    expect(apiState.rotateCalls).toBe(1)
  })

  test('rotation with correct old keyMaterial succeeds and re-caches the DEK', async () => {
    // Enroll with old-pw, then rotate to new-pw. The DEK bytes don't
    // change, only the wrapping: the cached DEK still decrypts content
    // encrypted before the rotation.
    const oldDek = await EncryptionService.ensureV2Enrollment('user-a', 'old-pw')
    const plaintext = 'pre-rotation ciphertext'
    const enc = await EncryptionService.encryptMessageV2(plaintext, oldDek)

    await EncryptionService.rotateV2Wrapping('user-a', 'old-pw', 'new-pw', 'step-up-token')
    expect(apiState.rotateCalls).toBe(1)
    // The rotation carries the step-up token.
    expect((apiMock as any).rotateWrappedDek).toHaveBeenLastCalledWith(expect.objectContaining({ prev_fingerprint: expect.any(String) }), 'step-up-token')

    // The cached DEK was replaced by `rotateV2Wrapping` with a fresh
    // CryptoKey handle. Decrypting pre-rotation ciphertext with the
    // post-rotation cached DEK must succeed (same underlying bytes).
    const newCached = EncryptionService.getCachedDek('user-a')
    expect(newCached).not.toBeNull()
    const dec = await EncryptionService.decryptMessageV2(enc.encryptedContent, enc.iv, newCached!)
    expect(dec).toBe(plaintext)
  })
})

describe('EncryptionService.deleteV2Wrapping', () => {
  test('deletes the server bundle AND clears the cached DEK', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    expect(EncryptionService.getCachedDek('user-a')).not.toBeNull()
    await EncryptionService.deleteV2Wrapping('step-up-token')
    expect(apiState.deleteCalls).toBe(1)
    expect((apiMock as any).deleteWrappedDek).toHaveBeenLastCalledWith('step-up-token')
    expect(apiState.bundle).toBeNull()
    expect(EncryptionService.getCachedDek('user-a')).toBeNull()
  })
})

describe('EncryptionService.encryptMessage / decryptMessage (no fallback)', () => {
  const ctx = Aad.message('chat-1', 'msg-1')

  test('refuse to encrypt without a cached DEK', async () => {
    await expect(EncryptionService.encryptMessage('secret', 'user-a', ctx)).rejects.toBeInstanceOf(EncryptionLockedError)
  })

  test('refuse to decrypt without a cached DEK', async () => {
    await expect(
      EncryptionService.decryptMessage({ encryptedContent: 'AAAA', iv: 'AAAA', enc_version: 3 }, 'user-a', ctx),
    ).rejects.toBeInstanceOf(EncryptionLockedError)
  })

  test('refuse unknown versions even when unlocked', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    for (const enc_version of [1, null, undefined, 4]) {
      await expect(
        EncryptionService.decryptMessage({ encryptedContent: 'AAAA', iv: 'AAAA', enc_version }, 'user-a', ctx),
      ).rejects.toBeInstanceOf(UnsupportedEncryptionVersionError)
    }
  })

  test('round-trip with the cached DEK and label rows v3 with an empty salt', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const enc = await EncryptionService.encryptMessage('hello', 'user-a', ctx)
    expect(enc.enc_version).toBe(ENC_VERSION)
    expect(ENC_VERSION).toBe(3)
    expect(enc.salt).toBe('')
    await expect(EncryptionService.decryptMessage(enc, 'user-a', ctx)).resolves.toBe('hello')
  })

  test('a DEK cached for another user is not used', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    await expect(EncryptionService.encryptMessage('hello', 'user-b', ctx)).rejects.toBeInstanceOf(EncryptionLockedError)
  })
})

describe('associated data (enc_version 3)', () => {
  test('is chutes-chat/v3/<kind>/<user_id>/<scope> for every kind', () => {
    expect(associatedDataString('u1', Aad.message('c1', 'm1'))).toBe('chutes-chat/v3/message/u1/c1/m1')
    expect(associatedDataString('u1', Aad.title('c1'))).toBe('chutes-chat/v3/title/u1/c1')
    expect(associatedDataString('u1', Aad.systemPrompt('c1'))).toBe('chutes-chat/v3/system_prompt/u1/c1')
    expect(associatedDataString('u1', Aad.summary('c1'))).toBe('chutes-chat/v3/summary/u1/c1')
    expect(associatedDataString('u1', Aad.customInstructions())).toBe('chutes-chat/v3/custom_instructions/u1/-')
    expect(associatedDataString('u1', Aad.fileMeta('f1'))).toBe('chutes-chat/v3/file_meta/u1/f1')
    expect(associatedDataString('u1', Aad.fileKey('f1'))).toBe('chutes-chat/v3/file_key/u1/f1')
    expect(associatedDataString('u1', Aad.shareOwnerKey('s_1-x'))).toBe('chutes-chat/v3/share_owner_key/u1/s_1-x')
    expect(associatedDataString('u1', Aad.searchIndex())).toBe('chutes-chat/v3/search_index/u1/-')
  })

  test('refuses ids that could make two contexts collide', () => {
    expect(() => Aad.message('c1/m1', 'x')).toThrow()
    expect(() => Aad.title('')).toThrow()
    expect(() => Aad.fileKey('a b')).toThrow()
    expect(() => associatedDataString('u/1', Aad.title('c1'))).toThrow()
  })

  test.each([
    ['another message of the chat', Aad.message('chat-1', 'msg-2')],
    ['the same message id in another chat', Aad.message('chat-2', 'msg-1')],
    ['another kind with the same scope', Aad.title('chat-1')],
    ['the chat summary', Aad.summary('chat-1')],
  ])('a message ciphertext moved to %s does not decrypt', async (_label, moved) => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const enc = await EncryptionService.encryptMessage('secret', 'user-a', Aad.message('chat-1', 'msg-1'))
    await expect(EncryptionService.decryptMessage(enc, 'user-a', moved)).rejects.toMatchObject({ name: 'OperationError' })
  })

  test('a title moved to another chat, or onto the system prompt, does not decrypt', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const enc = await EncryptionService.encryptMessage('My chat', 'user-a', Aad.title('chat-1'))
    await expect(EncryptionService.decryptMessage(enc, 'user-a', Aad.title('chat-2'))).rejects.toBeDefined()
    await expect(EncryptionService.decryptMessage(enc, 'user-a', Aad.systemPrompt('chat-1'))).rejects.toBeDefined()
    await expect(EncryptionService.decryptMessage(enc, 'user-a', Aad.title('chat-1'))).resolves.toBe('My chat')
  })

  test('the user id is bound too (same DEK, other user id)', async () => {
    const dek = await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const enc = await EncryptionService.encryptMessage('secret', 'user-a', Aad.customInstructions())
    EncryptionService.cacheDek('user-b', dek)
    await expect(EncryptionService.decryptMessage(enc, 'user-b', Aad.customInstructions())).rejects.toBeDefined()
  })

  test('bytes (file keys, the search index) are bound the same way', async () => {
    await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const plain = crypto.getRandomValues(new Uint8Array(32))
    const enc = await EncryptionService.encryptBytes(plain, 'user-a', Aad.fileKey('file-1'))
    await expect(EncryptionService.decryptBytes(enc, 'user-a', Aad.fileKey('file-1'))).resolves.toEqual(plain)
    await expect(EncryptionService.decryptBytes(enc, 'user-a', Aad.fileKey('file-2'))).rejects.toBeDefined()
    await expect(EncryptionService.decryptBytes(enc, 'user-a', Aad.fileMeta('file-1'))).rejects.toBeDefined()
  })

  test('v2 rows (no associated data) are readable only outside production builds', async () => {
    const dek = await EncryptionService.ensureV2Enrollment('user-a', 'pw')
    const legacy = await EncryptionService.encryptMessageV2('old fixture', dek)
    const row = { ...legacy, enc_version: LEGACY_ENC_VERSION }
    await expect(EncryptionService.decryptMessage(row, 'user-a', Aad.message('c', 'm'))).resolves.toBe('old fixture')

    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
    try {
      const prod = await import('./encryption')
      expect(prod.READS_LEGACY_V2).toBe(false)
      prod.EncryptionService.cacheDek('user-a', dek)
      await expect(prod.EncryptionService.decryptMessage(row, 'user-a', prod.Aad.message('c', 'm')))
        .rejects.toBeInstanceOf(prod.UnsupportedEncryptionVersionError)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})

describe('key chain known-answer vector', () => {
  // Computed independently with Node's crypto (pbkdf2Sync + aes-256-gcm):
  // PIN '4821' for 'chutes-user-123' with pin_salt 00..0f gives the session
  // key below; KEK = PBKDF2-SHA256(`${chutesUserId}:${sessionKey}`,
  // dek_salt 10..1f, 100k); the bundle wraps DEK 20..3f as IV||CT||tag; the
  // message was encrypted under that DEK. Any change to the derivation
  // strings or parameters breaks this — and every existing account.
  const sessionKey = 'ehrWEMUNpJ8qgIjgmQmhD7N/Pa7xjsOR2xfWuMJumTU='
  const bundle = {
    wrapped_dek: 'oKGio6Slpqeoqaqrwjcgb/3trgp0hmXetTqS3r86trYTyJTvvI7ok95Ur8zsFy1UJ3A8GOeA996+Pd23',
    dek_salt: 'EBESExQVFhcYGRobHB0eHw==',
    dek_iterations: 100_000,
    dek_kdf: 'pbkdf2-sha256-100000',
    fingerprint: 'fp-vector',
  }

  test('a returning user unwraps the stored bundle and reads old messages', async () => {
    apiState.bundle = bundle
    const dek = await EncryptionService.ensureV2Enrollment('user-v', v2KeyMaterial('chutes-user-123', sessionKey))
    expect(apiState.enrollCalls).toBe(0)
    const plaintext = await EncryptionService.decryptMessageV2(
      '6OsmDvgYDNtk3XTPe+kxNU5WWhJwCjYbnBb7ftj2G+hckfdJQaycc926',
      'sLGys7S1tre4ubq7',
      dek,
    )
    expect(plaintext).toBe('hello from a v2 ciphertext')
  })

  test('the wrong key material fails to unwrap (OperationError)', async () => {
    apiState.bundle = bundle
    await expect(
      EncryptionService.ensureV2Enrollment('user-v', v2KeyMaterial('chutes-user-123', 'wrong')),
    ).rejects.toMatchObject({ name: 'OperationError' })
    expect(EncryptionService.getCachedDek('user-v')).toBeNull()
  })
})
