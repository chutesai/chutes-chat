/**
 * Encryption bootstrap: from "is there a session?" to an unwrapped DEK.
 *
 * One state machine that every page shares.
 *
 *   signed_out       no session, or the session was rejected
 *   needs_pin_setup  signed in, no PIN yet (first time; the backend creates
 *                    the chat account at sign-in, and setting the PIN accepts
 *                    the terms)
 *   locked           PIN set, but no usable key for this user in this browser
 *   standby          share pages only: a key is stored in this
 *                    browser, but it isn't loaded until the viewer asks to
 *                    copy the chat ("Continue in your account")
 *   ready            DEK unlocked and cached in memory
 *
 * The DEK survives reloads as a non-extractable CryptoKey in IndexedDB
 * (lib/dek-store.ts), checked against the server's bundle fingerprint; the
 * PIN-derived key is never stored.
 *
 * The session is the site's server-side session (an HttpOnly cookie): the
 * bootstrap starts from the session read (`GET /api/chat/session`), which
 * carries the account and the CSRF token for writes (lib/auth.ts).
 */

import * as api from './api'
import { auth, type User } from './auth'
import { deleteStoredDek, loadStoredDek, saveStoredDek, wrappedDekFingerprint } from './dek-store'
import { EncryptionService, StaleEnrollmentError } from './encryption'
import type { PinSessionKey } from './session-key'
import { searchPinned } from './websearch/pin'

export type EncryptionStatus = 'signed_out' | 'needs_pin_setup' | 'locked' | 'standby' | 'ready'

export interface BootstrapResult {
  status: EncryptionStatus
  user: User | null
  /** A user-facing note, e.g. why a stored key was discarded. */
  notice?: string
}

export interface BootstrapOptions {
  /**
   * Don't load the stored DEK (share pages): a page showing someone
   * else's content keeps the key out of memory until the viewer asks for
   * it. Resolves 'standby' where it would have been 'ready'.
   */
  deferUnlock?: boolean
}

const STALE_KEY_NOTICE = 'Your saved key no longer matches this account. Enter your PIN to unlock.'

/**
 * The KEK key material for the v2 DEK: `${chutesUserId}:${pinSessionKey}`.
 * It must never change or existing wrapped DEKs stop unwrapping.
 */
export function v2KeyMaterial(chutesUserId: string, sessionKey: string): string {
  return `${chutesUserId}:${sessionKey}`
}

/** Where each status lives in the app. */
export function routeForStatus(status: EncryptionStatus): string {
  switch (status) {
    case 'signed_out':
      return '/signin/'
    case 'needs_pin_setup':
      return '/setup-pin/'
    case 'locked':
      return '/unlock/'
    case 'standby':
    case 'ready':
      return '/'
  }
}

/**
 * The signed-in user from the session read, which carries what the bootstrap needs: the account id (the Chutes user
 * id, which every ciphertext's associated data names), the PIN flag and the Chutes connection.
 */
export function sessionUser(session: api.ChatSession): User {
  const account = session.user
  if (!account || typeof account.id !== 'string' || !account.id || typeof account.chutes_user_id !== 'string') {
    throw new Error('The session read has no account. Reload to try again.')
  }
  return {
    id: account.id,
    chutes_user_id: account.chutes_user_id,
    chutes_username: account.chutes_username ?? null,
    chutes_connected: session.chutes_connected === true,
    has_encryption_pin: session.has_encryption_pin === true,
    is_active: true,
    web_search_enabled: session.web_search_enabled === true,
    e2e_inference: session.e2e_inference === true,
  }
}

/**
 * Whether to offer the web search tool: only when the backend says so (the session's `web_search_enabled`) and this
 * build pins the search VMs' measurement key and endpoint (lib/websearch/pins.json; without them no search VM can be
 * verified). Stored messages keep their citations either way.
 */
export function webSearchAvailable(user: Pick<User, 'web_search_enabled'> | null | undefined): boolean {
  return user?.web_search_enabled === true && searchPinned()
}

export async function bootstrapEncryption(options: BootstrapOptions = {}): Promise<BootstrapResult> {
  const epoch = EncryptionService.authEpoch()
  const session = await api.getSession()
  if (epoch !== EncryptionService.authEpoch()) throw new StaleEnrollmentError()
  if (!session.signed_in) {
    // A session this browser held has ended (signed out elsewhere, expired,
    // revoked): every sign-out cleanup runs.
    if (auth.isAuthenticated()) auth.clearAuth()
    else auth.setCsrfToken(null)
    return { status: 'signed_out', user: null }
  }
  auth.setCsrfToken(session.csrf_token ?? null)

  const user = sessionUser(session)
  auth.updateUser(user)

  if (!user.has_encryption_pin) {
    return { status: 'needs_pin_setup', user }
  }

  // Already unlocked in this tab.
  if (EncryptionService.getCachedDek(user.id)) return { status: 'ready', user }

  const stored = await loadStoredDek(user.id)
  if (!stored || stored.chutesUserId !== user.chutes_user_id) {
    if (stored) await deleteStoredDek(user.id) // belongs to another identity
    return { status: 'locked', user }
  }
  if (options.deferUnlock) return { status: 'standby', user }

  // The stored key must still match the server's bundle: a PIN reset (new
  // DEK) or a re-wrap elsewhere changes it, and then the PIN is needed.
  const bundle = await api.getWrappedDek()
  const fingerprint = bundle ? await wrappedDekFingerprint(bundle.wrapped_dek) : null
  if (!fingerprint || fingerprint !== stored.fingerprint) {
    await deleteStoredDek(user.id)
    return { status: 'locked', user, notice: STALE_KEY_NOTICE }
  }
  EncryptionService.cacheDekIfCurrent(user.id, stored.dek, fingerprint, epoch)
  return { status: 'ready', user }
}

function isUnwrapFailure(err: unknown): boolean {
  // WebCrypto reports a failed AES-GCM authentication (wrong KEK) as an
  // OperationError DOMException.
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'OperationError'
}

/** The verified PIN key doesn't unwrap the account's data key (a bundle made under another PIN). */
export class StaleDataKeyError extends Error {
  constructor() {
    super(STALE_KEY_NOTICE)
    this.name = 'StaleDataKeyError'
  }
}

/**
 * Unlock with a verified PIN session key: unwrap (or, the first time,
 * enroll) the DEK, cache it in memory, and store it non-extractable in this
 * browser so reloads stay unlocked. The session key itself is dropped.
 * Resolves whether the key could be stored (false: this tab only).
 */
export async function unlockWithSessionKey(user: Pick<User, 'id' | 'chutes_user_id'>, sessionKey: PinSessionKey): Promise<boolean> {
  if (sessionKey.chutesUserId !== user.chutes_user_id) throw new Error('This PIN key belongs to another account.')
  let dek: CryptoKey
  try {
    dek = await EncryptionService.ensureV2Enrollment(user.id, v2KeyMaterial(user.chutes_user_id, sessionKey.key))
  } catch (err) {
    if (isUnwrapFailure(err)) throw new StaleDataKeyError()
    throw err
  }
  const fingerprint = EncryptionService.getCachedDekFingerprint(user.id)
  if (!fingerprint) return false
  const stillSignedIn = () => EncryptionService.getCachedDek(user.id) === dek
  if (!stillSignedIn()) throw new StaleEnrollmentError()
  const saved = await saveStoredDek({ userId: user.id, chutesUserId: user.chutes_user_id, dek, fingerprint }).catch(() => false)
  // Signed out while the write was in flight: the sign-out cleanup may
  // already have run, so take the key back out.
  if (!stillSignedIn()) {
    await deleteStoredDek(user.id)
    throw new StaleEnrollmentError()
  }
  return saved
}
