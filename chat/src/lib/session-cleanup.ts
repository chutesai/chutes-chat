/**
 * Everything that every way of signing out must remove, registered in one
 * place.
 *
 * Imported by components/encryption-provider.tsx, which the root layout
 * renders on every page, so these cleanups are registered whichever page
 * the sign-out happens on: the chat, /unlock, /setup-pin, a share page, or
 * a bootstrap that finds the session rejected (401). They run from
 * `auth.clearAuth()`, which every sign-out path goes through (explicit
 * sign-out, a 401 from the API, PIN reset, a session read that finds the
 * session ended).
 *
 * Modules that hold plaintext in memory (the message graph, the in-memory
 * search index, attachment text) still clear themselves through their own
 * `onAuthCleared` registrations; they only hold anything once loaded.
 *
 * Cross-tab: a sign-out in one tab removes the signed-in user from
 * localStorage (the session itself is an HttpOnly cookie, lib/auth.ts) and
 * says so on a BroadcastChannel; the `storage` and channel listeners below
 * run `clearAuth()` in every other tab, so none keeps a DEK or decrypted
 * chats in memory (either one is enough: the channel also works where
 * storage doesn't). A different account appearing in another tab reloads
 * this one.
 *
 * Clear-Site-Data: the explicit sign-out also asks the browser to drop the
 * origin's caches and storage, and removes the kept video jobs
 * (lib/api.ts `signOut`).
 */

import { AUTH_STORAGE_KEYS, SESSION_KEY_STORAGE_KEY, auth } from './auth'
import { clearStoredDeks } from './dek-store'
import { cleanupDecryptedFiles } from './file-decryption'
import { clearAllDrafts } from './hooks/useDraftState'
import { clearPendingShare } from './pending-share'
import { idbDeletePrefix, SEARCH_INDEX_KEY_PREFIX } from './search/idb'
import { clearAppCaches } from './sw-caches'

/** Every cleanup, in order. Exported for tests. */
export const SESSION_CLEANUPS: ReadonlyArray<{ name: string; run: () => void | Promise<void> }> = [
  { name: 'drafts', run: () => clearAllDrafts() },
  { name: 'pending share', run: () => clearPendingShare() },
  { name: 'decrypted files', run: () => cleanupDecryptedFiles() },
  { name: 'search index', run: () => idbDeletePrefix(SEARCH_INDEX_KEY_PREFIX) },
  { name: 'stored DEK', run: () => clearStoredDeks() },
  { name: 'caches', run: () => clearAppCaches() },
  {
    name: 'legacy session key',
    run: () => {
      try { localStorage.removeItem(SESSION_KEY_STORAGE_KEY) } catch { /* storage unavailable */ }
    },
  },
]

/** Run every cleanup now (also what clearAuth triggers). Never throws. */
export async function runSessionCleanups(): Promise<void> {
  await Promise.all(SESSION_CLEANUPS.map(async ({ name, run }) => {
    try {
      await run()
    } catch (err) {
      console.warn(`[session-cleanup] ${name} failed:`, err)
    }
  }))
}

function userIdOf(raw: string | null): string | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { id?: unknown }
    return typeof parsed?.id === 'string' ? parsed.id : null
  } catch {
    return null
  }
}

function storedUserId(): string | null {
  try {
    return userIdOf(localStorage.getItem(AUTH_STORAGE_KEYS.user))
  } catch {
    return null
  }
}

/**
 * Another tab changed the session: signed out (the user removed, or the
 * storage cleared) → sign this tab out too; signed in as someone else →
 * reload into that session.
 */
export function handleSessionStorageEvent(event: Pick<StorageEvent, 'key' | 'oldValue' | 'newValue'> & { storageArea?: Storage | null }): void {
  if (event.storageArea && typeof localStorage !== 'undefined' && event.storageArea !== localStorage) return
  if (event.key === null) {
    // localStorage.clear() in another tab (a sign-out's Clear-Site-Data, say).
    if (!storedUserId()) auth.clearAuth()
    return
  }
  if (event.key !== AUTH_STORAGE_KEYS.user) return
  const before = userIdOf(event.oldValue)
  const after = userIdOf(event.newValue)
  if (!after) {
    if (!storedUserId()) auth.clearAuth()
    return
  }
  if (before && before !== after && typeof window !== 'undefined') window.location.reload()
}

/** The channel this browser's tabs tell each other about the session on (components/encryption-provider.tsx too). */
export const SESSION_CHANNEL = 'chutes-chat-session'
export const SIGNED_OUT_MESSAGE = 'signed-out'

// A clear this tab makes because another tab said so is not said again: every tab hears the first tab itself.
let clearingForAnotherTab = false

/** Another tab signed out (its clearAuth ran): sign this tab out too. */
export function handleSessionBroadcast(data: unknown): void {
  if ((data as { type?: unknown } | null)?.type !== SIGNED_OUT_MESSAGE) return
  if (!auth.getUser() && !auth.getCsrfToken()) return
  clearingForAnotherTab = true
  try {
    auth.clearAuth()
  } finally {
    clearingForAnotherTab = false
  }
}

function openSessionChannel(): BroadcastChannel | null {
  try {
    if (typeof BroadcastChannel === 'undefined') return null
    const channel = new BroadcastChannel(SESSION_CHANNEL)
    // Node (the tests) would otherwise keep running for it; browsers have no unref.
    ;(channel as BroadcastChannel & { unref?: () => void }).unref?.()
    return channel
  } catch {
    return null
  }
}

let installed = false

/** Register the cleanups and the cross-tab listeners (idempotent; runs on import in the browser). */
export function installSessionCleanup(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  auth.onAuthCleared(() => { void runSessionCleanups() })
  window.addEventListener('storage', handleSessionStorageEvent)
  const channel = openSessionChannel()
  if (channel) {
    channel.addEventListener('message', (event: MessageEvent) => handleSessionBroadcast(event.data))
    auth.onAuthCleared(() => {
      if (clearingForAnotherTab) return
      try { channel.postMessage({ type: SIGNED_OUT_MESSAGE }) } catch { /* channel closed */ }
    })
  }
  // A raw PIN-derived key left behind by an earlier build.
  try { localStorage.removeItem(SESSION_KEY_STORAGE_KEY) } catch { /* storage unavailable */ }
}

installSessionCleanup()
