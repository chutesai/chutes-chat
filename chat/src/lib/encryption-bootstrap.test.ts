/**
 * The encryption bootstrap state machine: signed_out -> needs_pin_setup ->
 * locked -> ready, plus 'standby' on share pages. The unlocked DEK is kept
 * as a non-extractable CryptoKey in IndexedDB, never the PIN-derived key.
 * Real WebCrypto, the real session client and fake-indexeddb; only the API
 * is mocked. The bootstrap starts from the session read (the site's session
 * is an HttpOnly cookie) and takes the chat account from it.
 */

import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api')>()
  const state: { session: any; sessionStatus: number; bundle: any; enrollCalls: number } = {
    session: { signed_in: false },
    sessionStatus: 200,
    bundle: null,
    enrollCalls: 0,
  }
  return {
    ...original,
    __state: state,
    getSession: vi.fn(async () => {
      if (state.sessionStatus !== 200) throw new original.ApiError('nope', state.sessionStatus)
      return state.session
    }),
    getWrappedDek: vi.fn(async () => state.bundle),
    enrollWrappedDek: vi.fn(async (bundle: any) => {
      state.enrollCalls += 1
      state.bundle = { ...bundle, fingerprint: 'fp' }
    }),
  }
})

// Whether this build pins the search VMs' measurement key (the bundle pins none yet; tests choose).
const searchPin = vi.hoisted(() => ({ pinned: false }))
vi.mock('./websearch/pin', () => ({ SEARCH_PINS: { measurementKeys: [], endpointIds: [], machineTypes: ['c3-standard-4'] }, searchPinned: () => searchPin.pinned }))

import * as api from './api'
import { auth } from './auth'
import { _resetDekStoreForTests, clearStoredDeks, loadStoredDek, saveStoredDek } from './dek-store'
import { EncryptionService } from './encryption'
import {
  StaleDataKeyError,
  bootstrapEncryption,
  routeForStatus,
  unlockWithSessionKey,
  v2KeyMaterial,
  webSearchAvailable,
} from './encryption-bootstrap'
import { derivePinSessionKey } from './session-key'

const apiState = (api as any).__state

const USER = {
  id: 'user-1',
  chutes_user_id: 'chutes-1',
  chutes_username: 'alice',
  chutes_connected: true,
  has_encryption_pin: true,
  is_active: true,
}
const SALT = 'AAECAwQFBgcICQoLDA0ODw=='

/** A signed-in session with a chat account (the browser remembers the user from an earlier read). */
function signIn(overrides: Record<string, unknown> = {}) {
  apiState.session = {
    signed_in: true, csrf_token: 'csrf-1', has_encryption_pin: true, chutes_connected: true,
    user: { id: USER.id, chutes_user_id: USER.chutes_user_id, chutes_username: USER.chutes_username },
    ...overrides,
  }
  auth.updateUser(USER as any)
}

/** Unlock with PIN `pin` as a returning (or first-time) user, then forget the in-memory DEK (a reload). */
async function unlockThenReload(pin = '1234') {
  const key = await derivePinSessionKey(USER.chutes_user_id, pin, SALT)
  await unlockWithSessionKey(USER, key)
  EncryptionService.clearCachedDek()
  return key
}

beforeEach(async () => {
  apiState.session = { signed_in: false }
  apiState.sessionStatus = 200
  apiState.bundle = null
  apiState.enrollCalls = 0
  EncryptionService.clearCachedDek()
  await clearStoredDeks()
})

afterEach(async () => {
  EncryptionService.clearCachedDek()
  await clearStoredDeks()
  _resetDekStoreForTests()
  vi.clearAllMocks()
})

describe('bootstrapEncryption', () => {
  it('is signed_out without a session', async () => {
    await expect(bootstrapEncryption()).resolves.toEqual({ status: 'signed_out', user: null })
    expect(api.getSession).toHaveBeenCalledTimes(1)
  })

  it('is signed_out (and clears auth) when the session this browser held has ended', async () => {
    signIn()
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    apiState.session = { signed_in: false }
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'signed_out' })
    expect(auth.getUser()).toBeNull()
    expect(cleared).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('takes the account from the session read alone', async () => {
    signIn()
    await expect(bootstrapEncryption()).resolves.toMatchObject({
      status: 'locked',
      user: { id: USER.id, chutes_user_id: USER.chutes_user_id, chutes_username: 'alice', chutes_connected: true, has_encryption_pin: true },
    })
    expect(api.getSession).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).toMatchObject({ id: USER.id, chutes_user_id: USER.chutes_user_id })
  })

  it('refuses a signed-in session read without an account', async () => {
    signIn({ user: null })
    await expect(bootstrapEncryption()).rejects.toThrow(/no account/)
    signIn({ user: { chutes_user_id: 'chutes-1' } })
    await expect(bootstrapEncryption()).rejects.toThrow(/no account/)
  })

  it('offers web search only when the session says the backend has it and the bundle pins the search VMs’ key', async () => {
    for (const pinned of [false, true]) {
      searchPin.pinned = pinned
      for (const [flag, expected] of [[undefined, false], [false, false], [true, true]] as const) {
        signIn(flag === undefined ? {} : { web_search_enabled: flag })
        const { user } = await bootstrapEncryption()
        expect(user?.web_search_enabled, String(flag)).toBe(expected)
        expect(webSearchAvailable(user), `${flag} pinned=${pinned}`).toBe(expected && pinned)
      }
    }
    searchPin.pinned = false
    expect(webSearchAvailable(null)).toBe(false)
  })

  it('keeps the session’s CSRF token for writes', async () => {
    signIn()
    await bootstrapEncryption()
    expect(auth.getCsrfToken()).toBe('csrf-1')
  })

  it('takes a new Chutes account from signed out straight to PIN setup (no terms or sign-up step)', async () => {
    apiState.session = { signed_in: false }
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'signed_out' })
    // Back from Sign in with Chutes: the backend created the chat account at sign-in.
    apiState.session = {
      signed_in: true, csrf_token: 'csrf-1', has_encryption_pin: false, chutes_connected: true,
      user: { id: 'chutes-new', chutes_user_id: 'chutes-new', chutes_username: 'newbie' },
    }
    const result = await bootstrapEncryption()
    expect(result.status).toBe('needs_pin_setup')
    expect(result.user).toMatchObject({ id: 'chutes-new', chutes_user_id: 'chutes-new', has_encryption_pin: false })
    expect(routeForStatus(result.status)).toBe('/setup-pin/')
    // A `terms_pending` field in the session changes nothing.
    apiState.session = { ...apiState.session, terms_pending: true }
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'needs_pin_setup' })
  })

  it('rethrows other failures so the UI can offer a retry', async () => {
    signIn()
    apiState.sessionStatus = 503
    await expect(bootstrapEncryption()).rejects.toBeInstanceOf(api.ApiError)
  })

  it('asks for PIN setup when the account has no PIN', async () => {
    signIn({ has_encryption_pin: false })
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'needs_pin_setup' })
  })

  it('is locked when no key is stored in this browser', async () => {
    signIn()
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'locked' })
    expect(api.getWrappedDek).not.toHaveBeenCalled()
  })

  it('first unlock enrolls a DEK, keeps it in memory and stores it non-extractable', async () => {
    signIn()
    const key = await derivePinSessionKey(USER.chutes_user_id, '1234', SALT)
    const spy = vi.spyOn(EncryptionService, 'ensureV2Enrollment')
    await expect(unlockWithSessionKey(USER, key)).resolves.toBe(true)
    expect(apiState.enrollCalls).toBe(1)
    expect(spy).toHaveBeenCalledWith(USER.id, v2KeyMaterial(USER.chutes_user_id, key.key))
    expect(v2KeyMaterial(USER.chutes_user_id, key.key)).toBe(`chutes-1:${key.key}`)
    expect(EncryptionService.getCachedDek(USER.id)).not.toBeNull()
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'ready', user: { id: USER.id } })

    const stored = await loadStoredDek(USER.id)
    expect(stored).not.toBeNull()
    expect(stored!.dek.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', stored!.dek)).rejects.toBeDefined()
  })

  it('a reload is ready from the stored DEK, with no PIN key anywhere in web storage', async () => {
    signIn()
    const key = await unlockThenReload()
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'ready' })
    expect(apiState.enrollCalls).toBe(1)
    expect(EncryptionService.getCachedDek(USER.id)).not.toBeNull()
    const everything = Object.keys(localStorage).map((k) => localStorage.getItem(k)).join('\n')
    expect(everything).not.toContain(key.key)
    expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
  })

  it('the stored DEK still decrypts what the unlocked session wrote', async () => {
    signIn()
    await unlockWithSessionKey(USER, await derivePinSessionKey(USER.chutes_user_id, '1234', SALT))
    const { Aad } = await import('./encryption')
    const enc = await EncryptionService.encryptMessage('before reload', USER.id, Aad.title('chat-1'))
    EncryptionService.clearCachedDek()
    await bootstrapEncryption()
    await expect(EncryptionService.decryptMessage(enc, USER.id, Aad.title('chat-1'))).resolves.toBe('before reload')
  })

  it("is locked (and drops the key) when the stored key is another identity's", async () => {
    signIn()
    const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await saveStoredDek({ userId: USER.id, chutesUserId: 'someone-else', dek, fingerprint: 'x' })
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'locked' })
    expect(await loadStoredDek(USER.id)).toBeNull()
  })

  it('is locked with a notice (and drops the key) when the server bundle changed elsewhere', async () => {
    signIn()
    await unlockThenReload()
    // A PIN reset on another device: a new bundle (new DEK) on the server.
    apiState.bundle = { ...apiState.bundle, wrapped_dek: btoa('a different bundle') }
    const result = await bootstrapEncryption()
    expect(result.status).toBe('locked')
    expect(result.notice).toMatch(/PIN/)
    expect(await loadStoredDek(USER.id)).toBeNull()
    expect(EncryptionService.getCachedDek(USER.id)).toBeNull()
  })

  it('is locked when the server no longer has a bundle', async () => {
    signIn()
    await unlockThenReload()
    apiState.bundle = null
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'locked' })
  })

  it('on a share page holds the stored key back: standby, nothing loaded', async () => {
    signIn()
    await unlockThenReload()
    vi.mocked(api.getWrappedDek).mockClear()
    await expect(bootstrapEncryption({ deferUnlock: true })).resolves.toMatchObject({ status: 'standby', user: { id: USER.id } })
    expect(EncryptionService.getCachedDek(USER.id)).toBeNull()
    expect(api.getWrappedDek).not.toHaveBeenCalled()
    // "Continue in your account": now it loads.
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'ready' })
    expect(EncryptionService.getCachedDek(USER.id)).not.toBeNull()
  })

  it('a share page without a stored key is simply locked', async () => {
    signIn()
    await expect(bootstrapEncryption({ deferUnlock: true })).resolves.toMatchObject({ status: 'locked' })
  })
})

describe('unlockWithSessionKey', () => {
  it('a key that does not unwrap the account bundle is a StaleDataKeyError, and nothing is stored', async () => {
    signIn()
    await unlockThenReload('1234')
    await clearStoredDeks()
    await expect(unlockWithSessionKey(USER, await derivePinSessionKey(USER.chutes_user_id, '9999', SALT)))
      .rejects.toBeInstanceOf(StaleDataKeyError)
    expect(await loadStoredDek(USER.id)).toBeNull()
  })

  it("refuses another identity's key", async () => {
    signIn()
    await expect(unlockWithSessionKey(USER, await derivePinSessionKey('someone-else', '1234', SALT))).rejects.toThrow()
  })

  it('does not leave a key behind when the session is cleared mid-unlock', async () => {
    signIn()
    const key = await derivePinSessionKey(USER.chutes_user_id, '1234', SALT)
    vi.mocked(api.getWrappedDek).mockImplementationOnce(async () => {
      auth.clearAuth()
      return apiState.bundle
    })
    await expect(unlockWithSessionKey(USER, key)).rejects.toMatchObject({ name: 'StaleEnrollmentError' })
    expect(await loadStoredDek(USER.id)).toBeNull()
  })
})

describe('routeForStatus', () => {
  it('maps each status to its page', () => {
    expect(routeForStatus('signed_out')).toBe('/signin/')
    expect(routeForStatus('needs_pin_setup')).toBe('/setup-pin/')
    expect(routeForStatus('locked')).toBe('/unlock/')
    expect(routeForStatus('standby')).toBe('/')
    expect(routeForStatus('ready')).toBe('/')
  })
})
