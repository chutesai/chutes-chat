/**
 * "Continue in your account" across sign-in.
 *
 * The share viewer strips the key from the address bar, and a sign-in goes
 * through the Chutes IdP and PIN setup/unlock, so the link would be lost on
 * the way. It is kept in this tab's sessionStorage instead (never in a URL,
 * never sent anywhere) for 30 minutes; the home page sends the user back to
 * `/s/<id>` once they're unlocked, and the viewer picks the key up and
 * starts the copy. Cleared on sign-out.
 */

import { auth } from './auth'

const STORAGE_KEY = 'chutes_chat_pending_share'
export const PENDING_SHARE_TTL_MS = 30 * 60 * 1000

export interface PendingShare {
  shareId: string
  /** The share key, base64url (what the link's fragment carried). */
  key: string
  at: number
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
}

export function rememberPendingShare(shareId: string, key: string): void {
  storage()?.setItem(STORAGE_KEY, JSON.stringify({ shareId, key, at: Date.now() } satisfies PendingShare))
}

/** The pending copy (of `shareId`, when given), or null; expired entries are dropped. */
export function peekPendingShare(shareId?: string): PendingShare | null {
  const store = storage()
  const raw = store?.getItem(STORAGE_KEY)
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<PendingShare>
    if (typeof value.shareId !== 'string' || typeof value.key !== 'string' || typeof value.at !== 'number') {
      throw new Error('malformed')
    }
    if (Date.now() - value.at > PENDING_SHARE_TTL_MS || value.at > Date.now() + 60_000) throw new Error('expired')
    if (shareId !== undefined && value.shareId !== shareId) return null
    return value as PendingShare
  } catch {
    store?.removeItem(STORAGE_KEY)
    return null
  }
}

export function clearPendingShare(): void {
  storage()?.removeItem(STORAGE_KEY)
}

if (typeof window !== 'undefined') {
  auth.onAuthCleared(() => clearPendingShare())
}
