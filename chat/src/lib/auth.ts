import { CHAT_SESSION } from './api-paths'
import { withTestModeHeader } from './test-mode'

/**
 * The session client. The session is a server-side session in an HttpOnly cookie this code never sees; a write carries
 * the session's CSRF token in `X-CSRF-Token`, and a 401 means signed out.
 *
 * What the browser keeps:
 *   - the CSRF token, in this module's memory only (read from `GET /api/chat/session`);
 *   - the signed-in user (ids and flags, never a credential) in memory and in localStorage under
 *     `AUTH_STORAGE_KEYS.user`, so other tabs notice a sign-out or another account (lib/session-cleanup.ts).
 *
 * Every sign-out path goes through `clearAuth()`, which runs the registered secret cleaners (the cached data key, the
 * decrypted files, drafts, the search index, …).
 */

/**
 * localStorage key where older builds kept the raw PIN-derived session key. Nothing writes it; it is removed on load
 * and on sign-out.
 */
export const SESSION_KEY_STORAGE_KEY = 'chutes_chat_session_key'

/**
 * The localStorage keys of the session (other tabs watch them, lib/session-cleanup.ts). `user` holds the signed-in
 * user's ids; the token keys are only ever removed (an older token-based client stored them).
 */
export const AUTH_STORAGE_KEYS = {
  user: 'chutes_chat_user',
  accessToken: 'chutes_chat_access_token',
  refreshToken: 'chutes_chat_refresh_token',
} as const

/** The older client's other keys, removed with the tokens. */
const LEGACY_STORAGE_KEYS = ['chutes_chat_auth_refresh_transition', 'chutes_chat_auth_refresh_lease']

/**
 * The signed-in user, from the session read (`GET /api/chat/session`, mapped in lib/encryption-bootstrap.ts
 * `sessionUser`). PIN key material and Chutes OAuth tokens are never part of it. `id` is the chat account's id: it is
 * part of every ciphertext's associated data (lib/encryption.ts), so it must be the server's stable account id.
 */
export interface User {
  id: string
  chutes_user_id: string
  chutes_username?: string | null
  chutes_connected: boolean
  chutes_connected_at?: string | null
  has_encryption_pin: boolean
  is_active: boolean
  /** Whether the backend offers the web search tool (the session's `web_search_enabled`; off unless it says true). */
  web_search_enabled?: boolean
  /** TEE models run end-to-end encrypted from this browser (the session's `e2e_inference`; absent = false). */
  e2e_inference?: boolean
  terms_accepted_at?: string | null
  created_at?: string | null
  updated_at?: string | null
  last_login?: string | null
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * The backend's answer to a write whose CSRF token doesn't match the session: the
 * token went stale (another tab signed in again, or the PIN set issued a new session). The write is sent once more
 * with the session's current token.
 */
export const CSRF_REFUSAL_DETAIL = 'Refresh the page and try again.'

function isWrite(init: RequestInit): boolean {
  return WRITE_METHODS.has((init.method ?? 'GET').toUpperCase())
}

/** A body that can be sent twice (a retried write): strings, bytes and nothing. Streams and forms are sent once. */
function replayableBody(body: BodyInit | null | undefined): boolean {
  return body == null || typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || (typeof Blob !== 'undefined' && body instanceof Blob)
}

async function isCsrfRefusal(response: Response): Promise<boolean> {
  if (response.status !== 403) return false
  try {
    const body = await response.clone().json() as { detail?: unknown }
    return body?.detail === CSRF_REFUSAL_DETAIL
  } catch {
    return false
  }
}

class SessionClient {
  private static csrfToken: string | null = null
  private static user: User | null = null
  private static sessionRead: Promise<string | null> | null = null

  /** The session's CSRF token, from the session read (null: signed out). */
  static setCsrfToken(csrfToken: string | null): void {
    this.csrfToken = csrfToken
  }

  static updateUser(user: User): void {
    this.user = user
    if (typeof window === 'undefined') return
    try {
      const serialized = JSON.stringify(user)
      if (localStorage.getItem(AUTH_STORAGE_KEYS.user) !== serialized) localStorage.setItem(AUTH_STORAGE_KEYS.user, serialized)
    } catch {
      // Storage unavailable: other tabs just won't hear about it.
    }
  }

  private static storedUser(): User | null {
    if (typeof window === 'undefined') return null
    try {
      const raw = localStorage.getItem(AUTH_STORAGE_KEYS.user)
      if (!raw) return null
      const parsed = JSON.parse(raw) as User
      return parsed && typeof parsed.id === 'string' ? parsed : null
    } catch {
      return null
    }
  }

  /** The signed-in user as last read (this tab, else the browser's last session read). */
  static getUser(): User | null {
    return this.user ?? this.storedUser()
  }

  /**
   * Whether this browser believes it is signed in. Only a hint (the cookie is HttpOnly): the bootstrap always reads
   * the session, which is the answer.
   */
  static isAuthenticated(): boolean {
    return this.getUser() !== null
  }

  static getCsrfToken(): string | null {
    return this.csrfToken
  }

  /** Forget the CSRF token (a new session was issued): the next write reads the session first. */
  static invalidateCsrfToken(): void {
    this.csrfToken = null
  }

  /**
   * Read the session for its CSRF token (one read in flight at a time). Writes made before the page's own session
   * read answered wait for this.
   */
  static async loadCsrfToken(): Promise<string | null> {
    if (!this.sessionRead) {
      this.sessionRead = (async () => {
        try {
          const response = await fetch(CHAT_SESSION, withTestModeHeader({ credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } }))
          if (!response.ok) return null
          const body = await response.json() as { signed_in?: unknown; csrf_token?: unknown }
          const token = body?.signed_in === true && typeof body.csrf_token === 'string' ? body.csrf_token : null
          this.csrfToken = token
          return token
        } catch {
          return null
        } finally {
          this.sessionRead = null
        }
      })()
    }
    return this.sessionRead
  }

  /** Test hook: forget this tab's session state (no cleanups run). */
  static _resetForTests(): void {
    this.csrfToken = null
    this.user = null
    this.sessionRead = null
  }

  // Registry of secret-cleanup callbacks. Modules holding in-memory secrets (EncryptionService's cached DEK) register
  // here at module-init time so clearAuth() can wipe them synchronously without a circular import. clearAuth runs on
  // sign-out and on every 401, which also covers a user switch in the same tab. Everything stored in the browser
  // (drafts, search index, pending share, file cache, the stored DEK, caches) is registered by lib/session-cleanup.ts,
  // which every page loads; only the kept video jobs stay until an explicit sign-out (`signOut` in lib/api.ts). UI state
  // (the EncryptionProvider) subscribes too, and unsubscribes on unmount.
  private static _secretsCleaners: Array<() => void> = []

  static onAuthCleared(cb: () => void): () => void {
    this._secretsCleaners.push(cb)
    return () => {
      this._secretsCleaners = this._secretsCleaners.filter((existing) => existing !== cb)
    }
  }

  /** Forget the session in this browser and run every cleanup (the server session is ended by lib/api.ts signOut). */
  static clearAuth(): void {
    this.csrfToken = null
    this.user = null
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(AUTH_STORAGE_KEYS.user)
        localStorage.removeItem(AUTH_STORAGE_KEYS.accessToken)
        localStorage.removeItem(AUTH_STORAGE_KEYS.refreshToken)
        for (const key of LEGACY_STORAGE_KEYS) localStorage.removeItem(key)
        // A PIN-derived session key left by an older build.
        localStorage.removeItem(SESSION_KEY_STORAGE_KEY)
      } catch {
        // Storage unavailable.
      }
    }
    for (const cb of [...this._secretsCleaners]) {
      try { cb() } catch (err) { console.warn('[auth] secret cleaner threw:', err) }
    }
  }

  private static async send(url: string, requestOptions: RequestInit, optional: boolean): Promise<Response> {
    const options = withTestModeHeader(requestOptions)
    const write = isWrite(options)
    const headers = new Headers(options.headers as HeadersInit | undefined)
    if (write) {
      const token = this.csrfToken ?? (await this.loadCsrfToken())
      if (token) headers.set('X-CSRF-Token', token)
    }
    let response = await fetch(url, { ...options, headers, credentials: 'same-origin' })
    if (write && replayableBody(options.body) && (await isCsrfRefusal(response))) {
      this.csrfToken = null
      const token = await this.loadCsrfToken()
      if (token) {
        headers.set('X-CSRF-Token', token)
        response = await fetch(url, { ...options, headers, credentials: 'same-origin' })
      }
    }
    if (response.status === 401 && !optional && this.isAuthenticated()) this.clearAuth()
    return response
  }

  /**
   * A request in the signed-in session: same-origin cookies, the CSRF header on writes, and the test-mode header in
   * test builds. A 401 means the session ended: local auth is cleared (every cleanup runs) and the response returned;
   * the EncryptionProvider's status change routes the UI to sign-in.
   */
  static async authFetch(url: string, options: RequestInit = {}): Promise<Response> {
    return this.send(url, options, false)
  }

  /** As authFetch, but a 401 is only an answer (the public share viewer may be signed out). */
  static async optionalAuthFetch(url: string, options: RequestInit = {}): Promise<Response> {
    return this.send(url, options, true)
  }
}

export const auth = SessionClient
