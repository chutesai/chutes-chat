/**
 * Step-up before destructive key operations: PIN reset, re-wrapping the DEK (PUT /encryption/dek) and dropping
 * it (DELETE /encryption/dek) need a fresh Chutes sign-in. The step-up is a server-side record: the IdP callback
 * checks the Chutes account is this session's and writes a single-use step-up for this session and purpose
 * (5 minutes); the protected route spends it before its own checks run. Nothing travels in the browser, so a stolen
 * request can't carry one.
 *
 *   beginStepUp(purpose)
 *     test mode  → POST /api/chat/test/step-up {purpose} (dev/test backends only) → run the operation now
 *     otherwise  → POST /api/chat/step-up/start {purpose} (a CSRF-checked write) → its authorize_url, checked to be
 *                  https on the IdP origin → remember the purpose in this browser → Chutes → the backend's
 *                  callback → /auth/callback/?step_up=<purpose> → the operation (completeStepUp, run by the
 *                  callback page)
 *
 * The callback page runs only an operation this browser started (the remembered purpose), so a crafted
 * `?step_up=pin_reset` link does nothing; and the server refuses an operation whose step-up this session doesn't hold.
 * The step-up is spent as soon as a request reaches the route, even when the route then refuses (a stale DEK
 * fingerprint, say), so callers read fresh state before starting one.
 *
 * Deleting the chat account (`account_delete`) takes the same round trip, from the settings panel or the unlock page
 * (components/delete-account.tsx).
 */

import * as api from './api'
import { auth } from './auth'
import { config } from './config'
import { markPinResetNotice } from './session-key'

export type StepUpPurpose = api.StepUpPurpose

const PURPOSES: ReadonlySet<StepUpPurpose> = new Set(['pin_reset', 'dek_rotate', 'dek_delete', 'account_delete'])

/** The step-up this browser started and the server's callback should come back with. */
const PURPOSE_KEY = 'chutes_chat_step_up_purpose'
/** As long as the server keeps the OAuth state (its sealed state cookie). */
export const STEP_UP_PENDING_TTL_MS = 10 * 60 * 1000

/** Remember that this browser started a step-up for `purpose` (until the sign-in it waits for expires). */
export function rememberStepUpPurpose(purpose: StepUpPurpose, now = Date.now()): void {
  try {
    localStorage.setItem(PURPOSE_KEY, JSON.stringify({ purpose, expires: now + STEP_UP_PENDING_TTL_MS }))
  } catch {
    // Storage unavailable: the callback then reports nothing to finish.
  }
}

/**
 * The purpose the callback came back with, if this browser started a step-up for it and it hasn't expired; used up
 * either way. Null otherwise.
 */
export function takeStepUpPurpose(returned: string | null, now = Date.now()): StepUpPurpose | null {
  let pending: { purpose?: unknown; expires?: unknown } | null = null
  try {
    const raw = localStorage.getItem(PURPOSE_KEY)
    localStorage.removeItem(PURPOSE_KEY)
    pending = raw ? JSON.parse(raw) : null
  } catch {
    pending = null
  }
  if (!pending || !PURPOSES.has(pending.purpose as StepUpPurpose)) return null
  if (typeof pending.expires !== 'number' || pending.expires <= now) return null
  if (returned !== api.SERVER_STEP_UP_PURPOSE[pending.purpose as StepUpPurpose]) return null
  return pending.purpose as StepUpPurpose
}

export type StepUpStart =
  /** Test mode: this session holds the step-up now; run the operation. */
  | { kind: 'ready' }
  /** The browser is on its way to Chutes; the callback page finishes the operation. */
  | { kind: 'redirect' }

/** Start a step-up for `purpose`. */
export async function beginStepUp(purpose: StepUpPurpose): Promise<StepUpStart> {
  if (config.TEST_MODE) {
    await api.testStepUp(purpose)
    return { kind: 'ready' }
  }
  const authorizeUrl = await api.startStepUp(purpose)
  rememberStepUpPurpose(purpose)
  window.location.assign(authorizeUrl)
  return { kind: 'redirect' }
}

/** What happened after a step-up was spent. */
export type StepUpOutcome =
  /** The PIN reset ran: the encrypted data is gone, and this browser's session continues without a PIN. */
  | { kind: 'pin_reset' }
  /** The chat account is deleted and this browser is signed out. */
  | { kind: 'account_deleted' }
  /** Nothing this page can finish (DEK re-wrap/drop are programmatic, or the purpose is unknown). */
  | { kind: 'unsupported'; purpose: string | null }

/**
 * Erase the account's encrypted data with this session's step-up. The server ends every other chat session and
 * issues this browser a fresh one; everything kept locally for the old key (the stored DEK, drafts, the search
 * index, …) is cleared here, and the next session read finds an account without a PIN.
 */
export async function resetPinWithStepUp(): Promise<void> {
  await api.resetEncryptionPin()
  markPinResetNotice()
  auth.clearAuth()
}

// Set when this page has deleted the chat account (in memory, since the deletion clears this origin's storage): the
// account-deleted page then shows its notice without waiting for the session state to follow.
let deletedHere = false

/** Whether this page deleted the chat account. */
export function accountDeletedHere(): boolean {
  return deletedHere
}

/**
 * Whether the account was deleted although the call failed. A refusal by the route (4xx) deleted nothing. Without an
 * answer of the route's own (the connection dropped, a gateway timed out while the server deleted a large account's
 * files), the session read decides: the deletion ends every session of the account.
 */
async function deletedWithoutAnAnswer(err: unknown): Promise<boolean> {
  if (err instanceof api.ApiError && err.status >= 400 && err.status < 500) return false
  try {
    return !(await api.getSession()).signed_in
  } catch {
    return false
  }
}

/**
 * Delete the chat account with this session's step-up. Replies, images and titles still generating are stopped first.
 * The server deletes everything the chat stores for the account and ends its sessions on every device; this browser
 * then clears what it kept for the account, as a sign-out does. A refusal leaves the account and the session as they
 * were.
 */
export async function deleteAccountWithStepUp(): Promise<void> {
  await api.cancelRunningCalls()
  try {
    await api.deleteAccount()
  } catch (err) {
    if (!(await deletedWithoutAnAnswer(err))) {
      api.resumeRelayCalls()
      throw err
    }
  }
  deletedHere = true
  auth.clearAuth()
  api.requestClearSiteData()
}

/** Run the operation a step-up was for (the callback page). */
export async function completeStepUp(purpose: StepUpPurpose | null): Promise<StepUpOutcome> {
  if (purpose === 'pin_reset') {
    await resetPinWithStepUp()
    return { kind: 'pin_reset' }
  }
  if (purpose === 'account_delete') {
    await deleteAccountWithStepUp()
    return { kind: 'account_deleted' }
  }
  return { kind: 'unsupported', purpose }
}
