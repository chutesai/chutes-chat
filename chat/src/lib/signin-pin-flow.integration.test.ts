/**
 * The sign-in and PIN flow, end to end against a live site API with chat test mode: sign in -> set up a PIN (Argon2id,
 * pin_kdf) -> DEK enrolled and stored non-extractable -> empty chat list, then sign out and come back -> locked ->
 * unlock with the PIN -> same DEK.
 *
 * Runs the real lib code (the session client, api, session-key, encryption, bootstrap) with real WebCrypto; only
 * skipped when no backend is configured. The session is the site's cookie, so `fetch` gets a small cookie jar here and
 * the site's Origin on writes (what a browser does):
 *
 *   CHUTES_CHAT_BACKEND_URL=http://127.0.0.1:8330 CHUTES_CHAT_SITE_ORIGIN=http://localhost:8331 pnpm test:chat -- signin-pin-flow
 *
 * The backend must run in development with CHAT_ENABLE_TEST_LOGIN=true and CHAT_SITE_ORIGIN set to the origin given.
 */

import 'fake-indexeddb/auto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', () => ({
  config: { API_URL: '/api/chat', TEST_MODE: true, E2E_HOOKS: false, BUILD_ID: 'test' },
}))

import * as api from './api'
import { auth } from './auth'
import { loadStoredDek } from './dek-store'
import { Aad, EncryptionService } from './encryption'
import { bootstrapEncryption, unlockWithSessionKey } from './encryption-bootstrap'
import { pinKdfFromResponse } from './pin-kdf'
import { createPinTestCiphertext, verifyPinZeroKnowledge } from './session-key'
import './session-cleanup'

const BACKEND = process.env.CHUTES_CHAT_BACKEND_URL
const SITE_ORIGIN = process.env.CHUTES_CHAT_SITE_ORIGIN ?? BACKEND

/** A browser's cookie handling for one origin, enough for the site's session and OAuth state cookies. */
function installCookieJar(): Map<string, string> {
  const jar = new Map<string, string>()
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const raw = String(input)
    const url = raw.startsWith('/') ? `${BACKEND}${raw}` : raw
    const headers = new Headers(init.headers as HeadersInit | undefined)
    if (init.credentials !== 'omit' && jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const method = (init.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') headers.set('origin', SITE_ORIGIN!)
    const response = await realFetch(url, { ...init, headers, redirect: 'manual' })
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';')
      const [name, ...value] = pair.split('=')
      const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a) || /^\s*expires=Thu, 01 Jan 1970/i.test(a))
      if (expired || !value.join('=')) jar.delete(name.trim())
      else jar.set(name.trim(), value.join('='))
    }
    return response
  })
  return jar
}

describe.skipIf(!BACKEND)('sign-in and PIN flow against a live backend', () => {
  let jar: Map<string, string>
  beforeAll(() => { jar = installCookieJar() })

  it('sign-in -> PIN setup -> DEK enrollment -> empty chat list -> re-unlock', { timeout: 30_000 }, async () => {
    const username = `flow-${Math.random().toString(36).slice(2, 10)}`
    const PIN = '2468'

    // 1. Sign in (test-only fake Chutes user) — first time: straight to PIN setup (the account exists from sign-in).
    await api.testLogin(username)
    const status = (await bootstrapEncryption()).status
    expect(status).toBe('needs_pin_setup')
    const user = auth.getUser()!
    expect(user.has_encryption_pin).toBe(false)
    const preSession = [...jar.entries()]

    // 2. PIN setup. The server ends every earlier session and issues this browser a fresh one.
    const { testCiphertext, testIv, pinSalt, pinKdf, sessionKey } = await createPinTestCiphertext(user.chutes_user_id, PIN)
    await api.setEncryptionPin({ pinSalt, testCiphertext, testIv, pinKdf })
    expect([...jar.entries()]).not.toEqual(preSession)
    const revoked = await globalThis.fetch(`${BACKEND}/api/chat/session`, { headers: { cookie: preSession.map(([k, v]) => `${k}=${v}`).join('; ') }, credentials: 'omit' })
    expect(await revoked.json()).toMatchObject({ signed_in: false })

    // 3. Unlocking enrolls the DEK, caches it and stores it (not the PIN key).
    expect(await api.getWrappedDek()).toBeNull()
    await unlockWithSessionKey(user, sessionKey)
    expect((await bootstrapEncryption()).status).toBe('ready')
    const bundle = await api.getWrappedDek()
    expect(bundle?.dek_kdf).toBe('pbkdf2-sha256-100000')
    expect(EncryptionService.getCachedDek(user.id)).not.toBeNull()
    expect(await loadStoredDek(user.id)).not.toBeNull()
    const sample = await EncryptionService.encryptMessage('hello', user.id, Aad.customInstructions())
    expect(sample.enc_version).toBe(3)

    // 4. The chat list is empty; the balance is the test-mode stub.
    await expect(api.getChats()).resolves.toEqual([])
    await expect(api.getChutesBalance()).resolves.toMatchObject({ connected: true, balance_usd: 10 })

    // 5. Sign out wipes the stored and the in-memory DEK.
    await api.signOut()
    await vi.waitFor(async () => expect(await loadStoredDek(user.id)).toBeNull())
    expect(EncryptionService.getCachedDek()).toBeNull()

    // 6. Returning user: locked until the PIN is entered.
    await api.testLogin(username)
    expect((await bootstrapEncryption()).status).toBe('locked')
    const verifyData = await api.getPinVerifyData()
    expect(verifyData.pin_kdf).toEqual(pinKdf)
    const args = [verifyData.pin_salt!, verifyData.test_ciphertext!, verifyData.test_iv!] as const
    const kdf = pinKdfFromResponse(verifyData.pin_kdf)
    expect(await verifyPinZeroKnowledge(verifyData.chutes_user_id, '0000', ...args, kdf)).toBeNull()
    const unlocked = await verifyPinZeroKnowledge(verifyData.chutes_user_id, PIN, ...args, kdf)
    expect(unlocked).not.toBeNull()
    await unlockWithSessionKey(auth.getUser()!, unlocked!)
    expect((await bootstrapEncryption()).status).toBe('ready')

    // Same DEK: no re-enrollment, and the earlier ciphertext decrypts.
    expect((await api.getWrappedDek())?.fingerprint).toBe(bundle?.fingerprint)
    await expect(EncryptionService.decryptMessage(sample, user.id, Aad.customInstructions())).resolves.toBe('hello')

    await api.signOut()
  })
})
