/**
 * Every sign-out path removes everything a session left in this
 * browser, whichever page it happens on, and a sign-out in one tab signs out
 * every tab. The cleanups are registered by lib/session-cleanup.ts, which
 * the root layout always loads (through components/encryption-provider).
 */

import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from './auth'
import { _resetDekStoreForTests, loadStoredDek, saveStoredDek } from './dek-store'
import { EncryptionService } from './encryption'
import { draftStorageKey } from './hooks/useDraftState'
import { peekPendingShare, rememberPendingShare } from './pending-share'
import { idbGet, idbSet, SEARCH_INDEX_KEY_PREFIX } from './search/idb'
import { handleSessionBroadcast, handleSessionStorageEvent, SESSION_CHANNEL, SESSION_CLEANUPS, SIGNED_OUT_MESSAGE, installSessionCleanup } from './session-cleanup'

installSessionCleanup()

const USER = { id: 'user-1', chutes_user_id: 'chutes-1' }
const USER_KEY = 'chutes_chat_user'

async function leaveTraces() {
  auth.updateUser(USER as never)
  auth.setCsrfToken('csrf-1')
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  EncryptionService.cacheDek(USER.id, dek, 'fp')
  await saveStoredDek({ userId: USER.id, chutesUserId: USER.chutes_user_id, dek, fingerprint: 'fp' })
  localStorage.setItem(draftStorageKey('composer:c1'), JSON.stringify({ data: 'unsent secret', meta: { savedAt: Date.now(), version: 1 } }))
  rememberPendingShare('share-1', 'k'.repeat(43))
  await idbSet(`${SEARCH_INDEX_KEY_PREFIX}${USER.id}`, { v: 2, iv: new Uint8Array(12), ct: new ArrayBuffer(4) })
  localStorage.setItem('chutes_chat_session_key', '{"key":"legacy raw PIN key"}')
  const cacheNames = new Set(['chutes-chat-shell-build1', 'other-app-cache'])
  vi.stubGlobal('caches', {
    keys: vi.fn(async () => [...cacheNames]),
    delete: vi.fn(async (name: string) => cacheNames.delete(name)),
  })
  return { cacheNames }
}

async function expectNoTraces(cacheNames: Set<string>) {
  await vi.waitFor(async () => {
    expect(await loadStoredDek(USER.id)).toBeNull()
    expect(await idbGet(`${SEARCH_INDEX_KEY_PREFIX}${USER.id}`)).toBeUndefined()
    expect(cacheNames.has('chutes-chat-shell-build1')).toBe(false)
  })
  expect(EncryptionService.getCachedDek(USER.id)).toBeNull()
  expect(localStorage.getItem(draftStorageKey('composer:c1', USER.id))).toBeNull()
  expect(peekPendingShare()).toBeNull()
  expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
  expect(auth.getUser()).toBeNull()
  expect(auth.getCsrfToken()).toBeNull()
  // Only this app's caches.
  expect(cacheNames.has('other-app-cache')).toBe(true)
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  EncryptionService.clearCachedDek()
  _resetDekStoreForTests()
})

describe('sign-out cleanups', () => {
  it('registers drafts, pending share, file cache, search index, stored DEK, caches and the legacy key', () => {
    expect(SESSION_CLEANUPS.map((c) => c.name)).toEqual([
      'drafts', 'pending share', 'decrypted files', 'search index', 'stored DEK', 'caches', 'legacy session key',
    ])
  })

  it('an explicit sign-out (chat menu, /unlock "Sign out") removes everything and asks for Clear-Site-Data', async () => {
    const { cacheNames } = await leaveTraces()
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = await import('./api')
    await api.signOut()
    await expectNoTraces(cacheNames)
    const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))
    expect(urls.some((u) => u.endsWith('/auth/logout'))).toBe(true)
    expect(urls).toContain('/auth/clear-site-data')
  })

  it('a bootstrap that finds the session ended removes everything', async () => {
    const { cacheNames } = await leaveTraces()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'expired' }), { status: 401 })))
    const { bootstrapEncryption } = await import('./encryption-bootstrap')
    await expect(bootstrapEncryption()).resolves.toMatchObject({ status: 'signed_out' })
    await expectNoTraces(cacheNames)
  })

  it('a 401 from the API (the session ended) removes everything', async () => {
    const { cacheNames } = await leaveTraces()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'Sign in to continue.' }), { status: 401 })))
    await auth.authFetch('/api/chat/chats/')
    await expectNoTraces(cacheNames)
  })

  it('removes a raw PIN key an older build left in localStorage, on load', async () => {
    vi.resetModules()
    localStorage.setItem('chutes_chat_session_key', '{"key":"legacy"}')
    await import('./session-cleanup')
    expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
  })
})

describe('cross-tab sign-out', () => {
  it('signs this tab out when another tab removes the signed-in user', async () => {
    const { cacheNames } = await leaveTraces()
    // The other tab's clearAuth(): the shared localStorage loses the user.
    localStorage.removeItem(USER_KEY)
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    handleSessionStorageEvent({ key: USER_KEY, oldValue: JSON.stringify(USER), newValue: null, storageArea: localStorage })
    expect(cleared).toHaveBeenCalledTimes(1)
    unsubscribe()
    await expectNoTraces(cacheNames)
  })

  it('also on localStorage.clear() in another tab', async () => {
    await leaveTraces()
    localStorage.clear()
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    handleSessionStorageEvent({ key: null, oldValue: null, newValue: null, storageArea: localStorage })
    expect(cleared).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('ignores another tab rewriting the same user (its session read)', async () => {
    await leaveTraces()
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    const updated = JSON.stringify({ ...USER, chutes_username: 'alex' })
    localStorage.setItem(USER_KEY, updated)
    handleSessionStorageEvent({ key: USER_KEY, oldValue: JSON.stringify(USER), newValue: updated, storageArea: localStorage })
    expect(cleared).not.toHaveBeenCalled()
    expect(EncryptionService.getCachedDek(USER.id)).not.toBeNull()
    unsubscribe()
  })

  it('ignores other keys and other storage areas', async () => {
    await leaveTraces()
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    handleSessionStorageEvent({ key: 'chutes_chat_draft_user-1:x', oldValue: 'a', newValue: null, storageArea: localStorage })
    handleSessionStorageEvent({ key: USER_KEY, oldValue: JSON.stringify(USER), newValue: null, storageArea: sessionStorage })
    expect(cleared).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('signs this tab out when another tab says so on the session channel (storage events aside)', async () => {
    const { cacheNames } = await leaveTraces()
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    handleSessionBroadcast({ type: 'unlocked' })
    expect(cleared).not.toHaveBeenCalled()
    handleSessionBroadcast({ type: SIGNED_OUT_MESSAGE })
    expect(cleared).toHaveBeenCalledTimes(1)
    // Nothing left to sign out: a second message is ignored.
    handleSessionBroadcast({ type: SIGNED_OUT_MESSAGE })
    expect(cleared).toHaveBeenCalledTimes(1)
    unsubscribe()
    await expectNoTraces(cacheNames)
  })

  it.skipIf(typeof BroadcastChannel === 'undefined')('says a sign-out on the channel, and doesn’t repeat one it heard', async () => {
    const other = new BroadcastChannel(SESSION_CHANNEL)
    const heard: unknown[] = []
    other.onmessage = (event) => { heard.push(event.data) }
    try {
      auth.updateUser(USER as never)
      auth.clearAuth()
      await vi.waitFor(() => expect(heard).toEqual([{ type: SIGNED_OUT_MESSAGE }]))
      auth.updateUser(USER as never)
      const cleared = vi.fn()
      const unsubscribe = auth.onAuthCleared(cleared)
      other.postMessage({ type: SIGNED_OUT_MESSAGE })
      await vi.waitFor(() => expect(cleared).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(heard).toHaveLength(1)
      unsubscribe()
    } finally {
      other.close()
    }
  })

  it('reloads when another account signs in elsewhere', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    handleSessionStorageEvent({ key: 'chutes_chat_user', oldValue: JSON.stringify({ id: 'a' }), newValue: JSON.stringify({ id: 'b' }), storageArea: localStorage })
    expect(reload).toHaveBeenCalledTimes(1)
    handleSessionStorageEvent({ key: 'chutes_chat_user', oldValue: JSON.stringify({ id: 'a' }), newValue: JSON.stringify({ id: 'a', chutes_username: 'x' }), storageArea: localStorage })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('is wired to the window storage event', async () => {
    await leaveTraces()
    localStorage.removeItem(USER_KEY)
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    window.dispatchEvent(new StorageEvent('storage', { key: USER_KEY, oldValue: JSON.stringify(USER), newValue: null, storageArea: localStorage }))
    expect(cleared).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})
