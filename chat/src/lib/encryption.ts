/**
 * Client-side encryption (v2 key handling, with every ciphertext bound to
 * its context: enc_version 3).
 *
 * Every piece of chat content is AES-256-GCM encrypted in the browser under
 * the user's data-encryption key (DEK) before it reaches the API; the server
 * stores ciphertext only. The DEK is random, generated once per account, and
 * stored on the server wrapped (AES-GCM) under a key-encryption key derived
 * from `${chutesUserId}:${pinSessionKey}` (PBKDF2-SHA256, 100k). Unwrapped,
 * it is a non-extractable CryptoKey: in this module's memory, and in this
 * browser's IndexedDB (lib/dek-store.ts) so a reload stays unlocked.
 *
 * enc_version 3: every write carries AES-GCM associated data
 * `chutes-chat/v3/<kind>/<user_id>/<scope>` (see `Aad`), so the server can't
 * move a ciphertext to another message, chat, file, share or user: it fails
 * to decrypt there and the UI shows "could not decrypt". enc_version 2 (no
 * associated data) is readable only outside production builds, for test
 * fixtures; production has no v2 data.
 *
 * encryptMessage/decryptMessage refuse to run without a cached DEK
 * (EncryptionLockedError) and reject any other enc_version.
 */

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { wrappedDekFingerprint } from '@/lib/dek-store'

// In-memory cache of the unwrapped DEK for the current session. Set by
// `EncryptionService.ensureV2Enrollment` (unlock / first enrollment) or from
// the stored non-extractable key (lib/dek-store.ts, bootstrap). Cleared on
// logout.
//
// One global slot, since one user is signed in at a time; the userId is kept
// alongside so a stale cache from a previous session never returns the wrong
// key after a user switch.
let _cachedDek: CryptoKey | null = null
let _cachedDekUserId: string | null = null
// SHA-256 hex of the server bundle the cached DEK came from (lib/dek-store.ts
// keeps it with the stored key, to notice a bundle that changed elsewhere).
let _cachedDekFingerprint: string | null = null

// Monotonic auth epoch, bumped on every clearAuth(). An in-flight
// enrollment promise captures the epoch when it starts; if the epoch
// advances before the promise finishes (sign-out, a 401, a same-tab user
// switch) the promise is stale and must not touch shared state.
// `_enrollmentInflight.clear()` only stops new callers from joining the
// stale promise; it can't rewind one already running, so the epoch check
// inside the promise body is what keeps user A's resolved DEK out of the
// server record and the in-memory cache after the session has moved on.
let _authEpoch = 0

// A synchronous cleanup registered with the session client, so every
// clearAuth() (sign-out, a 401, a manual reset) wipes the cached DEK and the
// in-flight enrollment promises and advances the auth epoch. Without the
// epoch bump, an enrollment that was already running could re-cache user A's
// DEK after the slot was wiped.
auth.onAuthCleared(() => {
  _cachedDek = null
  _cachedDekUserId = null
  _cachedDekFingerprint = null
  _enrollmentInflight.clear()
  _authEpoch += 1
})

/**
 * Thrown by `ensureV2Enrollment` when `clearAuth()` fires while the
 * enrollment was in-flight, so the now-stale enrollment is abandoned instead
 * of writing the previous session's DEK to the server or the cache.
 */
export class StaleEnrollmentError extends Error {
  constructor() {
    super('v2 enrollment aborted: auth was cleared mid-flight')
    this.name = 'StaleEnrollmentError'
  }
}

/** No DEK is cached: the user hasn't unlocked with their PIN yet. */
export class EncryptionLockedError extends Error {
  constructor() {
    super('Encryption is locked: unlock with your PIN before reading or writing chats')
    this.name = 'EncryptionLockedError'
  }
}

/** Ciphertext labelled with an encryption version this client can't read. */
export class UnsupportedEncryptionVersionError extends Error {
  constructor(public readonly encVersion: unknown) {
    super(`Unsupported encryption version: ${String(encVersion)}`)
    this.name = 'UnsupportedEncryptionVersionError'
  }
}

/** The encryption version of every write (AES-GCM under the DEK, with associated data). */
export const ENC_VERSION = 3 as const

/** The earlier format (no associated data): read-only, and only outside production builds. */
export const LEGACY_ENC_VERSION = 2 as const

/** Whether v2 rows may still be read (test fixtures; never in a production build). */
export const READS_LEGACY_V2 = process.env.NODE_ENV !== 'production'

/** What a ciphertext is (the `<kind>` of its associated data). */
export type AadKind =
  | 'message'
  | 'title'
  | 'system_prompt'
  | 'summary'
  | 'custom_instructions'
  | 'file_meta'
  | 'file_key'
  | 'share_owner_key'
  | 'search_index'

/** Where a ciphertext belongs: its kind and scope. */
export interface AadContext {
  kind: AadKind
  scope: string
}

const AAD_PREFIX = 'chutes-chat/v3'
const AAD_ID = /^[A-Za-z0-9_-]{1,128}$/

/** A server or client id as an associated-data segment (no '/' or other separators). */
function aadId(value: string, what: string): string {
  if (typeof value !== 'string' || !AAD_ID.test(value)) {
    throw new Error(`Can't bind ciphertext to ${what}: unexpected id ${JSON.stringify(String(value).slice(0, 40))}`)
  }
  return value
}

/** The associated-data contexts, one per kind. */
export const Aad = {
  message: (chatId: string, messageId: string): AadContext => ({
    kind: 'message',
    scope: `${aadId(chatId, 'a chat')}/${aadId(messageId, 'a message')}`,
  }),
  title: (chatId: string): AadContext => ({ kind: 'title', scope: aadId(chatId, 'a chat') }),
  systemPrompt: (chatId: string): AadContext => ({ kind: 'system_prompt', scope: aadId(chatId, 'a chat') }),
  summary: (chatId: string): AadContext => ({ kind: 'summary', scope: aadId(chatId, 'a chat') }),
  customInstructions: (): AadContext => ({ kind: 'custom_instructions', scope: '-' }),
  fileMeta: (fileId: string): AadContext => ({ kind: 'file_meta', scope: aadId(fileId, 'a file') }),
  fileKey: (fileId: string): AadContext => ({ kind: 'file_key', scope: aadId(fileId, 'a file') }),
  shareOwnerKey: (shareId: string): AadContext => ({ kind: 'share_owner_key', scope: aadId(shareId, 'a share') }),
  searchIndex: (): AadContext => ({ kind: 'search_index', scope: '-' }),
} as const

/** The associated-data string: `chutes-chat/v3/<kind>/<user_id>/<scope>`. */
export function associatedDataString(userId: string, ctx: AadContext): string {
  return `${AAD_PREFIX}/${ctx.kind}/${aadId(userId, 'a user')}/${ctx.scope}`
}

function associatedData(userId: string, ctx: AadContext): Uint8Array {
  return new TextEncoder().encode(associatedDataString(userId, ctx))
}

export interface EncryptedPayload {
  encryptedContent: string
  iv: string
  /** Always ''; kept because the message API sends it on every write. */
  salt: string
  enc_version: typeof ENC_VERSION
}

/** Raw AES-GCM output (file keys, the search index). */
export interface EncryptedBytes {
  iv: Uint8Array
  ciphertext: Uint8Array
}

export class EncryptionService {
  private static bytesToBase64(bytes: Uint8Array): string {
    // Chunk to avoid call stack limits for large payloads (attachments).
    const chunkSize = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    }
    return btoa(binary)
  }

  private static base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  }

  /**
   * Encrypt a message (or any text: titles, summaries) with the cached DEK,
   * bound to `ctx` (enc_version 3). Throws EncryptionLockedError when no DEK
   * is cached. Callers must forward `enc_version` (and `salt`) to the API so
   * the row is labelled correctly.
   *
   * `userId` must match the cached DEK's owner (a stale cache across a
   * same-tab user switch is refused); it is also part of the associated
   * data.
   */
  static async encryptMessage(content: string, userId: string, ctx: AadContext): Promise<EncryptedPayload> {
    const dek = this.requireDek(userId)
    const encrypted = await this.encryptMessageV3(content, dek, associatedData(userId, ctx))
    return { ...encrypted, enc_version: ENC_VERSION }
  }

  /**
   * Decrypt a stored row encrypted for `ctx`. Refuses other versions (v2
   * outside production builds aside) and a locked session; a ciphertext
   * moved from another context fails AES-GCM authentication.
   */
  static async decryptMessage(
    payload: { encryptedContent: string; iv: string; enc_version: number | null | undefined },
    userId: string,
    ctx: AadContext,
  ): Promise<string> {
    const legacy = payload.enc_version === LEGACY_ENC_VERSION && READS_LEGACY_V2
    if (payload.enc_version !== ENC_VERSION && !legacy) {
      throw new UnsupportedEncryptionVersionError(payload.enc_version)
    }
    const dek = this.requireDek(userId)
    if (legacy) return this.decryptMessageV2(payload.encryptedContent, payload.iv, dek)
    return this.decryptMessageV3(payload.encryptedContent, payload.iv, dek, associatedData(userId, ctx))
  }

  /** Encrypt raw bytes (a file key, the search index) under the DEK, bound to `ctx`. */
  static async encryptBytes(plaintext: Uint8Array, userId: string, ctx: AadContext): Promise<EncryptedBytes> {
    const dek = this.requireDek(userId)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: associatedData(userId, ctx) as BufferSource },
      dek,
      plaintext as BufferSource,
    ))
    return { iv, ciphertext }
  }

  /** Inverse of encryptBytes (v3 only). */
  static async decryptBytes(encrypted: EncryptedBytes, userId: string, ctx: AadContext): Promise<Uint8Array> {
    const dek = this.requireDek(userId)
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: encrypted.iv as BufferSource, additionalData: associatedData(userId, ctx) as BufferSource },
      dek,
      encrypted.ciphertext as BufferSource,
    ))
  }

  private static requireDek(userId: string): CryptoKey {
    if (!userId) throw new EncryptionLockedError()
    const dek = this.getCachedDek(userId)
    if (!dek) throw new EncryptionLockedError()
    return dek
  }

  // ---------------------------------------------------------------------
  // Encryption v2 key handling (the wrapped DEK)
  //
  // PBKDF2 runs once per unlock (deriveKEK + unwrap); per-message
  // encrypt/decrypt is AES-GCM only.
  // ---------------------------------------------------------------------

  /**
   * Generate a fresh 32-byte DEK (data-encryption key). Used at user
   * enrollment time; the result is wrapped immediately and never persists
   * outside memory in plaintext.
   *
   * The returned key is extractable (for wrapping). The caller must
   * re-import it as non-extractable before caching it, as the enrollment
   * branch of `ensureV2Enrollment` does, so a first-session DEK is as
   * non-extractable as a returning user's unwrapped one.
   */
  static async generateDek(): Promise<CryptoKey> {
    return crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true, // extractable so we can wrap it
      ['encrypt', 'decrypt'],
    )
  }

  /**
   * Derive a key-encryption-key from the key material
   * (`${chutesUserId}:${pinSessionKey}`) + a per-user salt. PBKDF2-SHA256,
   * 100k iterations by default; runs once per unlock.
   */
  static async deriveKEK(keyMaterial: string, salt: Uint8Array, iterations = 100000): Promise<CryptoKey> {
    const encoder = new TextEncoder()
    const baseKey = await crypto.subtle.importKey(
      'raw',
      encoder.encode(keyMaterial),
      'PBKDF2',
      false,
      ['deriveKey'],
    )
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
      baseKey,
      // The KEK is used only for AES-GCM-wrapping the DEK ciphertext; we
      // never use it to encrypt user content.
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  }

  /**
   * Wrap a DEK with the KEK using AES-GCM.
   * Returns IV || ciphertext in one byte array; the salt is the caller's
   * input.
   */
  static async wrapDek(dek: CryptoKey, kek: CryptoKey): Promise<{
    wrapped: Uint8Array
  }> {
    // Export the raw DEK bytes; immediately encrypt and discard.
    const raw = await crypto.subtle.exportKey('raw', dek)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      kek,
      raw as ArrayBuffer,
    )
    // Pack IV || ciphertext into one blob.
    const out = new Uint8Array(iv.length + ct.byteLength)
    out.set(iv, 0)
    out.set(new Uint8Array(ct), iv.length)
    return { wrapped: out }
  }

  /**
   * Inverse of wrapDek: unwrap into a non-extractable CryptoKey suitable
   * for per-message AES-GCM ops.
   */
  static async unwrapDek(wrapped: Uint8Array, kek: CryptoKey): Promise<CryptoKey> {
    if (wrapped.length < 13) throw new Error('wrapped DEK too short')
    const iv = wrapped.subarray(0, 12)
    const ct = wrapped.subarray(12)
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      kek,
      ct as BufferSource,
    )
    return crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable
      ['encrypt', 'decrypt'],
    )
  }

  /** Cache the unwrapped DEK in module memory for the current session. */
  static cacheDek(userId: string, dek: CryptoKey, fingerprint: string | null = null): void {
    _cachedDek = dek
    _cachedDekUserId = userId
    _cachedDekFingerprint = fingerprint
  }

  /**
   * The auth epoch (bumped by every clearAuth()). Async code that will cache
   * a DEK captures it first and passes it to `cacheDekIfCurrent`.
   */
  static authEpoch(): number {
    return _authEpoch
  }

  /** cacheDek, unless auth was cleared since `epoch` (StaleEnrollmentError then). */
  static cacheDekIfCurrent(userId: string, dek: CryptoKey, fingerprint: string, epoch: number): void {
    if (epoch !== _authEpoch) throw new StaleEnrollmentError()
    this.cacheDek(userId, dek, fingerprint)
  }

  /** The bundle fingerprint of the cached DEK of `userId`, if known. */
  static getCachedDekFingerprint(userId: string): string | null {
    return _cachedDekUserId === userId ? _cachedDekFingerprint : null
  }

  /**
   * Read the cached DEK. If `userId` is provided and doesn't match the
   * cached session, returns null (defensive against stale caches across
   * user-switch). Without `userId`, returns whatever's cached for the
   * current session.
   */
  static getCachedDek(userId?: string): CryptoKey | null {
    if (userId && _cachedDekUserId !== userId) return null
    return _cachedDek
  }

  /** Clear the cached DEK (logout / PIN change). */
  static clearCachedDek(): void {
    _cachedDek = null
    _cachedDekUserId = null
    _cachedDekFingerprint = null
  }

  /**
   * AES-GCM under `dek` with a fresh 12-byte IV and the given associated
   * data (v3). Per-message work only: no KDF. The salt slot stays empty.
   */
  static async encryptMessageV3(
    content: string,
    dek: CryptoKey,
    additionalData: Uint8Array,
  ): Promise<{ encryptedContent: string; iv: string; salt: string }> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const buf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: additionalData as BufferSource },
      dek,
      new TextEncoder().encode(content),
    )
    return {
      encryptedContent: this.bytesToBase64(new Uint8Array(buf)),
      iv: this.bytesToBase64(iv),
      salt: '',
    }
  }

  /** Decrypt a v3 ciphertext; throws (OperationError) when the associated data differs. */
  static async decryptMessageV3(
    encryptedContent: string,
    iv: string,
    dek: CryptoKey,
    additionalData: Uint8Array,
  ): Promise<string> {
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.base64ToBytes(iv) as BufferSource, additionalData: additionalData as BufferSource },
      dek,
      this.base64ToBytes(encryptedContent) as BufferSource,
    )
    return new TextDecoder().decode(buf)
  }

  /** The earlier format (no associated data). Tests and legacy fixtures only. */
  static async encryptMessageV2(
    content: string,
    dek: CryptoKey,
  ): Promise<{ encryptedContent: string; iv: string; salt: string }> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const buf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      dek,
      new TextEncoder().encode(content),
    )
    return {
      encryptedContent: this.bytesToBase64(new Uint8Array(buf)),
      iv: this.bytesToBase64(iv),
      salt: '',
    }
  }

  /** Decrypt a v2 (no associated data) ciphertext. */
  static async decryptMessageV2(
    encryptedContent: string,
    iv: string,
    dek: CryptoKey,
  ): Promise<string> {
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.base64ToBytes(iv) as BufferSource },
      dek,
      this.base64ToBytes(encryptedContent) as BufferSource,
    )
    return new TextDecoder().decode(buf)
  }

  /**
   * Rotate the wrapping under a new keyMaterial, for a credentials change
   * (a PIN change). Needs a fresh step-up (lib/step-up.ts). The DEK itself
   * doesn't rotate: the existing DEK is re-wrapped under a new KEK, so
   * existing ciphertext stays decryptable.
   *
   * Idempotent: if the user isn't enrolled (no wrapped DEK on the server)
   * this is a no-op. The caller must know the old key material: the cached
   * CryptoKey is non-extractable, so the raw DEK is re-unwrapped from the
   * server copy.
   */
  static async rotateV2Wrapping(
    userId: string,
    oldKeyMaterial: string,
    newKeyMaterial: string,
    stepUpToken: string,
  ): Promise<void> {
    const existing = await api.getWrappedDek()
    if (!existing) return  // not enrolled; nothing to rotate

    // Unwrap to raw bytes (we can't re-export from the cached CryptoKey
    // because it was imported as non-extractable).
    const oldWrapped = this.base64ToBytes(existing.wrapped_dek)
    const oldSalt = this.base64ToBytes(existing.dek_salt)
    if (oldWrapped.length < 13) throw new Error('rotateV2Wrapping: wrapped DEK too short')
    const oldIv = oldWrapped.subarray(0, 12)
    const oldCt = oldWrapped.subarray(12)

    // Idempotency: tolerate the already-rotated state. If oldKeyMaterial
    // can't unwrap but newKeyMaterial can, a previous attempt already
    // committed the rotation; cache the DEK under the new handle and
    // return without re-rotating (a retry after a failure between the PUT
    // and the caller's follow-up work would otherwise lock the user out).
    const oldKek = await this.deriveKEK(oldKeyMaterial, oldSalt, existing.dek_iterations)
    let rawDek: ArrayBuffer
    try {
      rawDek = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: oldIv as BufferSource },
        oldKek,
        oldCt as BufferSource,
      )
    } catch (oldUnwrapErr) {
      try {
        const newKekProbe = await this.deriveKEK(newKeyMaterial, oldSalt, existing.dek_iterations)
        const alreadyRotatedRawDek = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: oldIv as BufferSource },
          newKekProbe,
          oldCt as BufferSource,
        )
        const dekKey = await crypto.subtle.importKey(
          'raw',
          alreadyRotatedRawDek,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        )
        this.cacheDek(userId, dekKey, await wrappedDekFingerprint(existing.wrapped_dek))
        return
      } catch {
        throw oldUnwrapErr
      }
    }

    // Re-wrap under fresh salt + new KEK + fresh IV.
    const newSalt = crypto.getRandomValues(new Uint8Array(16))
    const newKek = await this.deriveKEK(newKeyMaterial, newSalt, 100000)
    const newIv = crypto.getRandomValues(new Uint8Array(12))
    const newCt = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: newIv as BufferSource },
      newKek,
      rawDek,
    )
    const newWrapped = new Uint8Array(newIv.length + newCt.byteLength)
    newWrapped.set(newIv, 0)
    newWrapped.set(new Uint8Array(newCt), newIv.length)

    // Echo the fingerprint we just unwrapped so the server can compare-
    // and-swap. A racing tab that committed a different rotation between
    // our GET and PUT will trip a 409 + canonical bundle here; we surface
    // that as WrappedDekConflictError so the caller can either adopt the
    // canonical bundle or escalate to the user.
    const prev_fingerprint = existing.fingerprint
    if (!prev_fingerprint) {
      throw new Error('rotateV2Wrapping: server did not return a fingerprint')
    }
    await api.rotateWrappedDek({
      wrapped_dek: this.bytesToBase64(newWrapped),
      dek_salt: this.bytesToBase64(newSalt),
      dek_iterations: 100000,
      dek_kdf: 'pbkdf2-sha256-100000',
      prev_fingerprint,
    }, stepUpToken)

    // Refresh the cache with the new non-extractable key handle. The DEK
    // bytes are unchanged; only the wrapping changed.
    const dekKey = await crypto.subtle.importKey(
      'raw',
      rawDek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    this.cacheDek(userId, dekKey, await wrappedDekFingerprint(this.bytesToBase64(newWrapped)))
  }

  /**
   * Drop the wrapped DEK on the server and clear the local cache. Recovery
   * tooling only: the PIN-reset endpoint already clears the bundle
   * server-side. Idempotent (404 is treated as already-deleted). Needs a
   * fresh step-up (lib/step-up.ts).
   */
  static async deleteV2Wrapping(stepUpToken: string): Promise<void> {
    await api.deleteWrappedDek(stepUpToken)
    this.clearCachedDek()
  }

  /**
   * Ensure the current user is enrolled and return the unwrapped DEK.
   * Idempotent: GET /encryption/dek → 404 means enroll, 200 means unwrap
   * with `keyMaterial` (`${chutesUserId}:${pinSessionKey}`) and cache.
   *
   * Uses a per-user single-flight lock so concurrent callers (e.g. parallel
   * effects) share the same enrollment work.
   */
  static async ensureV2Enrollment(
    userId: string,
    keyMaterial: string,
  ): Promise<CryptoKey> {
    const cached = this.getCachedDek(userId)
    if (cached) return cached

    let inflight = _enrollmentInflight.get(userId)
    if (!inflight) {
      // Snapshot the auth epoch at promise-creation time. Every state
      // mutation below (server enroll, DEK cache) is gated on the epoch
      // still matching — see StaleEnrollmentError.
      const startEpoch = _authEpoch
      inflight = (async () => {
        try {
          const existing = await api.getWrappedDek()
          // Bail before any write/cache if auth was cleared during the
          // GET: the session (and thus the server-side DEK record) may now
          // belong to a different user.
          if (_authEpoch !== startEpoch) throw new StaleEnrollmentError()
          let dek: CryptoKey
          let fingerprint: string
          if (existing) {
            // Returning user — unwrap the persisted bundle.
            const wrapped = this.base64ToBytes(existing.wrapped_dek)
            const salt = this.base64ToBytes(existing.dek_salt)
            const kek = await this.deriveKEK(keyMaterial, salt, existing.dek_iterations)
            dek = await this.unwrapDek(wrapped, kek)
            fingerprint = await wrappedDekFingerprint(existing.wrapped_dek)
          } else {
            // First-time enrollment.
            const extractableDek = await this.generateDek()
            const salt = crypto.getRandomValues(new Uint8Array(16))
            const kek = await this.deriveKEK(keyMaterial, salt, 100000)
            const { wrapped } = await this.wrapDek(extractableDek, kek)
            // Guard the server write itself: if auth cleared while we
            // were deriving/wrapping, do not POST this user's DEK (it
            // would land under whatever account the current session names).
            if (_authEpoch !== startEpoch) throw new StaleEnrollmentError()
            let conflictDek: CryptoKey | null = null
            const wrappedB64 = this.bytesToBase64(wrapped)
            fingerprint = await wrappedDekFingerprint(wrappedB64)
            try {
              await api.enrollWrappedDek({
                wrapped_dek: wrappedB64,
                dek_salt: this.bytesToBase64(salt),
                dek_iterations: 100000,
                dek_kdf: 'pbkdf2-sha256-100000',
              })
            } catch (err) {
              // Racing tab won the enrollment. Unwrap the canonical bundle
              // with the user's keyMaterial so both tabs end up using the
              // same DEK, rather than this tab carrying a forked DEK that
              // would render the winner's ciphertext unreadable.
              if (err instanceof api.WrappedDekConflictError && err.current) {
                const winnerWrapped = this.base64ToBytes(err.current.wrapped_dek)
                const winnerSalt = this.base64ToBytes(err.current.dek_salt)
                const winnerKek = await this.deriveKEK(keyMaterial, winnerSalt, err.current.dek_iterations)
                conflictDek = await this.unwrapDek(winnerWrapped, winnerKek)
                fingerprint = await wrappedDekFingerprint(err.current.wrapped_dek)
              } else {
                throw err
              }
            }
            if (conflictDek) {
              dek = conflictDek
            } else {
              // Re-import the raw DEK bytes as a non-extractable CryptoKey
              // before caching, as `unwrapDek` does for a returning user,
              // so the cached key's bytes can't be exported. The
              // extractable handle goes out of scope at the end of this
              // block.
              const rawDek = await crypto.subtle.exportKey('raw', extractableDek)
              dek = await crypto.subtle.importKey(
                'raw',
                rawDek,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt'],
              )
            }
          }
          // Final gate: never repopulate the DEK slot for a session that
          // has already been torn down.
          if (_authEpoch !== startEpoch) throw new StaleEnrollmentError()
          this.cacheDek(userId, dek, fingerprint)
          return dek
        } finally {
          // Only retract our own entry. After a clearAuth()+re-enroll for the
          // same userId, a newer promise may already own the slot; an
          // unconditional delete would orphan that live single-flight
          // entry and let concurrent callers start redundant enrollments.
          if (_enrollmentInflight.get(userId) === inflight) {
            _enrollmentInflight.delete(userId)
          }
        }
      })()
      _enrollmentInflight.set(userId, inflight)
    }
    return inflight
  }
}

// Internal — kept here so the static methods above can reach it.
const _enrollmentInflight = new Map<string, Promise<CryptoKey>>()