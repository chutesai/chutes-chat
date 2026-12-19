/**
 * PIN session key: derivation (legacy PBKDF2 and Argon2id),
 * zero-knowledge verification, and that it is never stored.
 *
 * The known-answer vectors pin the exact derivation strings and parameters
 * (`${chutesUserId}:${pin}`): PBKDF2-SHA256 200k computed with Node's
 * crypto.pbkdf2Sync; Argon2id computed independently with Node's
 * crypto.argon2Sync and argon2-cffi (both agree). If one of these fails,
 * the change would make every existing account's data undecryptable.
 */

import { describe, expect, it } from 'vitest'
import { DEFAULT_PIN_KDF, PIN_KDF_BOUNDS, UnsupportedPinKdfError, validatePinKdf, type PinKdfParams } from './pin-kdf'
import {
  PIN_TEST_VALUE,
  createPinTestCiphertext,
  derivePinSessionKey,
  markPinResetNotice,
  takePinResetNotice,
  verifyPinZeroKnowledge,
} from './session-key'

const USER_ID = 'chutes-user-123'
const SALT_B64 = 'AAECAwQFBgcICQoLDA0ODw==' // bytes 00..0f
const LIGHT_KDF: PinKdfParams = { alg: 'argon2id', m: 19456, t: 2, p: 1, v: 1 }

describe('derivePinSessionKey (legacy PBKDF2, accounts without pin_kdf)', () => {
  it('matches the known-answer vector for an explicit salt', async () => {
    const key = await derivePinSessionKey(USER_ID, '4821', SALT_B64)
    expect(key).toEqual({
      key: 'ehrWEMUNpJ8qgIjgmQmhD7N/Pa7xjsOR2xfWuMJumTU=',
      salt: SALT_B64,
      keyType: 'pin',
      chutesUserId: USER_ID,
      kdf: null,
    })
  })

  it('falls back to SHA-256(lowercased user id)[0:16] as the salt', async () => {
    const key = await derivePinSessionKey('Chutes-User-123', '4821')
    expect(key.salt).toBe('4WZNpiDVE0BzyJvnbMvXDA==')
    expect(key.key).toBe('acmHW5noeNEdbwXsFoK1CD0VwPr9QWnOFwAhMUcdHjs=')
  })

  it('accepts URL-safe base64 salts', async () => {
    const standard = await derivePinSessionKey(USER_ID, '4821', 'Pz8_Pz8_Pz8_Pz8_Pz8_Pw')
    const urlSafe = await derivePinSessionKey(USER_ID, '4821', 'Pz8/Pz8/Pz8/Pz8/Pz8/Pw==')
    expect(standard.key).toBe(urlSafe.key)
  })
})

describe('derivePinSessionKey (Argon2id, pin_kdf)', () => {
  it('matches the known-answer vector at the default parameters (64 MiB, 3 passes)', async () => {
    expect(DEFAULT_PIN_KDF).toEqual({ alg: 'argon2id', m: 65536, t: 3, p: 1, v: 1 })
    const key = await derivePinSessionKey(USER_ID, '4821', SALT_B64, DEFAULT_PIN_KDF)
    expect(key).toEqual({
      key: '/VojYb0f0mDecrALNOoBIFUsSUavQNC5L5SuikSZUYg=',
      salt: SALT_B64,
      keyType: 'pin',
      chutesUserId: USER_ID,
      kdf: DEFAULT_PIN_KDF,
    })
  })

  it('matches the known-answer vector at other parameters (the stored pin_kdf is honoured)', async () => {
    const key = await derivePinSessionKey(USER_ID, '4821', SALT_B64, LIGHT_KDF)
    expect(key.key).toBe('PcKjBdb5/F1SosTM1N6nPOe+Q7oRlIKBgFZXtabjGfI=')
  })

  it('differs from the legacy PBKDF2 key for the same PIN and salt', async () => {
    const legacy = await derivePinSessionKey(USER_ID, '4821', SALT_B64)
    const argon = await derivePinSessionKey(USER_ID, '4821', SALT_B64, LIGHT_KDF)
    expect(argon.key).not.toBe(legacy.key)
  })

  it('needs an explicit salt', async () => {
    await expect(derivePinSessionKey(USER_ID, '4821', undefined, LIGHT_KDF)).rejects.toThrow(/salt/)
  })
})

describe('pin_kdf validation', () => {
  it('accepts the default parameters', () => {
    expect(validatePinKdf({ ...DEFAULT_PIN_KDF })).toEqual(DEFAULT_PIN_KDF)
  })

  it.each([
    ['another algorithm', { ...DEFAULT_PIN_KDF, alg: 'scrypt' }],
    ['another version', { ...DEFAULT_PIN_KDF, v: 2 }],
    ['trivially little memory', { ...DEFAULT_PIN_KDF, m: 8 }],
    ['memory that could exhaust a phone', { ...DEFAULT_PIN_KDF, m: PIN_KDF_BOUNDS.m.max * 4 }],
    ['zero passes', { ...DEFAULT_PIN_KDF, t: 0 }],
    ['minutes of passes', { ...DEFAULT_PIN_KDF, t: 1000 }],
    ['fractional values', { ...DEFAULT_PIN_KDF, m: 65536.5 }],
    ['too many lanes', { ...DEFAULT_PIN_KDF, p: 64 }],
    ['not an object', 'argon2id'],
  ])('refuses %s (a server cannot weaken or stall the KDF)', async (_label, params) => {
    expect(() => validatePinKdf(params)).toThrow(UnsupportedPinKdfError)
    await expect(derivePinSessionKey(USER_ID, '4821', SALT_B64, params as PinKdfParams)).rejects.toBeInstanceOf(UnsupportedPinKdfError)
  })
})

describe('zero-knowledge PIN verification', () => {
  it('uses the chutes-chat test value', () => {
    expect(PIN_TEST_VALUE).toBe('CHUTES_CHAT_PIN_VERIFY_2026')
  })

  it('sets new PINs up with Argon2id at the default parameters', async () => {
    const created = await createPinTestCiphertext(USER_ID, 'correct horse')
    expect(created.pinKdf).toEqual(DEFAULT_PIN_KDF)
    expect(created.sessionKey.kdf).toEqual(DEFAULT_PIN_KDF)
  })

  it('round-trips: the right PIN yields the same session key', async () => {
    const created = await createPinTestCiphertext(USER_ID, 'correct horse', LIGHT_KDF)
    const verified = await verifyPinZeroKnowledge(
      USER_ID, 'correct horse', created.pinSalt, created.testCiphertext, created.testIv, created.pinKdf,
    )
    expect(verified).toEqual(created.sessionKey)
  })

  it('returns null for a wrong PIN', async () => {
    const created = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    await expect(
      verifyPinZeroKnowledge(USER_ID, '1235', created.pinSalt, created.testCiphertext, created.testIv, created.pinKdf),
    ).resolves.toBeNull()
  })

  it('returns null for another identity with the same PIN', async () => {
    const created = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    await expect(
      verifyPinZeroKnowledge('someone-else', '1234', created.pinSalt, created.testCiphertext, created.testIv, created.pinKdf),
    ).resolves.toBeNull()
  })

  it('an Argon2id account does not verify with the legacy KDF (pin_kdf dropped by the server)', async () => {
    const created = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    await expect(
      verifyPinZeroKnowledge(USER_ID, '1234', created.pinSalt, created.testCiphertext, created.testIv, null),
    ).resolves.toBeNull()
  })

  it('legacy accounts (no pin_kdf) still verify with PBKDF2', async () => {
    const legacy = await derivePinSessionKey(USER_ID, '4821', SALT_B64)
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(legacy.key), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['encrypt'])
    const iv = new Uint8Array(12)
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(PIN_TEST_VALUE)))
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
    await expect(verifyPinZeroKnowledge(USER_ID, '4821', SALT_B64, b64(ct), b64(iv), undefined)).resolves.toEqual(legacy)
  })

  it('uses a fresh salt and IV per setup', async () => {
    const a = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    const b = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    expect(a.pinSalt).not.toBe(b.pinSalt)
    expect(a.testIv).not.toBe(b.testIv)
    expect(a.sessionKey.key).not.toBe(b.sessionKey.key)
  })
})

describe('session key storage', () => {
  it('derivation and verification never write the PIN key to web storage', async () => {
    const created = await createPinTestCiphertext(USER_ID, '1234', LIGHT_KDF)
    await verifyPinZeroKnowledge(USER_ID, '1234', created.pinSalt, created.testCiphertext, created.testIv, created.pinKdf)
    const everything = [
      ...Object.keys(localStorage).map((k) => localStorage.getItem(k)),
      ...Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k)),
    ].join('\n')
    expect(everything).not.toContain(created.sessionKey.key)
    expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
  })

  it('carries a one-shot PIN-reset notice', () => {
    expect(takePinResetNotice()).toBe(false)
    markPinResetNotice()
    expect(takePinResetNotice()).toBe(true)
    expect(takePinResetNotice()).toBe(false)
  })
})
