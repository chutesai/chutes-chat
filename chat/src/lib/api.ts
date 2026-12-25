/**
 * API client for the chat backend: session, sign-in and sign-out, encryption
 * PIN and step-up, wrapped DEK, balance and models, user settings, chats,
 * messages, files, image generation, titles and share links.
 *
 * Every authenticated call goes through `auth.authFetch`. Unauthenticated
 * calls go through `publicFetch`, which adds the test-mode header. Chat and
 * message content is v3 ciphertext (bound to its context) produced by the
 * caller.
 */

import { config } from './config'
import { auth, type User } from './auth'
import {
  ACCOUNT_DELETE,
  CHAT_SESSION,
  MAX_MODEL_REQUEST_BYTES,
  PIN_RESET,
  PIN_SET,
  PIN_VERIFY_DATA,
  SITE_LOGOUT,
  TEST_LOGIN,
  TEST_STEP_UP,
  signInStartUrl,
  MESSAGE_CANCEL,
  STEP_UP_START,
  type ServerStepUpPurpose,
} from './api-paths'
import { withTestModeHeader } from './test-mode'
import { e2eChuteFor } from './e2e/models'
import { dropIncognitoFile, incognitoContextSettings, isIncognitoChatId, isIncognitoFileId } from './incognito'
import { clearVideoJobs } from './pending-video-jobs'
import type { SendHistoryEntry } from './send-history'
import type { PinKdfParams } from './pin-kdf'
import { sanitizeCitations, type E2ERecord, type SearchVmRecord } from './message-payload'
import { validateAuthUrl } from './safe-urls'
import type {
  ChatContextStats,
  ChatModelSettings,
  ChatUISettings,
  ContextDefaults,
  ContextEvent,
  ModelInfo,
  ModelSamplingPreset,
} from './types'

export type { User } from './auth'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** An HTTP error carrying the response status and the backend's `detail`. */
export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly detail?: unknown) {
    super(message)
    this.name = 'ApiError'
  }
}

// Parse a failed response's body without masking the real failure: proxies
// answer 5xx with HTML or empty bodies, and a bare `response.json()` there
// throws a SyntaxError that replaces the actual HTTP error.
async function parseErrorDetail(response: Response): Promise<{ detail?: unknown; message?: string }> {
  const body = await response.json().catch(() => ({}))
  // FastAPI request-validation errors (422) carry `detail` as an array of
  // `{loc, msg}` objects.
  if (body && Array.isArray(body.detail)) {
    return { ...body, detail: formatValidationDetail(body.detail) }
  }
  return body ?? {}
}

function formatValidationDetail(detail: unknown[]): string {
  return detail
    .map((item) => {
      if (!item || typeof item !== 'object') return String(item)
      const { loc, msg } = item as { loc?: unknown; msg?: unknown }
      const field = Array.isArray(loc) ? loc.filter((part) => part !== 'body').join('.') : ''
      return field ? `${field}: ${String(msg ?? 'invalid')}` : String(msg ?? 'invalid')
    })
    .join('; ')
}

/** Statuses that come from the edge/proxy rather than the backend. */
export function gatewayErrorMessage(status: number): string | undefined {
  if (status === 524 || status === 504) return 'The request timed out. Please try again.'
  if (status === 502 || status === 503 || (status >= 520 && status <= 530)) {
    return 'The server is temporarily unreachable. Please try again in a moment.'
  }
  return undefined
}

/** Statuses with a sentence of their own when the server sent none (quota, rate limits). */
export function limitErrorMessage(status: number): string | undefined {
  if (status === 413) return 'Your encrypted storage is full. Delete some chats or files and try again.'
  if (status === 429) return 'Too many requests right now. Please wait a moment and try again.'
  return undefined
}

/**
 * The model routes' body limit (lib/api-paths.ts `MAX_MODEL_REQUEST_BYTES`, 30 MiB: Cloud Run refuses larger HTTP/1
 * bodies). A larger request is refused here, before anything is sent.
 */
export const REQUEST_TOO_LARGE_MESSAGE = 'This request is too large to send (the limit is 30 MB). Remove some attachments and try again.'

export function modelRequestTooLarge(body: string): boolean {
  // UTF-8 is at most 3 bytes per UTF-16 unit: only a long body needs encoding to be sure.
  if (body.length * 3 <= MAX_MODEL_REQUEST_BYTES) return false
  return new TextEncoder().encode(body).byteLength > MAX_MODEL_REQUEST_BYTES
}

async function toApiError(response: Response, fallback: string): Promise<ApiError> {
  const body = await parseErrorDetail(response)
  const detail = typeof body.detail === 'string' ? body.detail.trim() : ''
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  // A structured detail ({error, message}, e.g. step_up_required) carries its sentence inside.
  const nested = body.detail && typeof body.detail === 'object' && typeof (body.detail as { message?: unknown }).message === 'string'
    ? ((body.detail as { message: string }).message).trim()
    : ''
  return new ApiError(
    detail || nested || message || limitErrorMessage(response.status) || gatewayErrorMessage(response.status) || fallback,
    response.status,
    body.detail,
  )
}

function publicFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, withTestModeHeader(init))
}

/** What a storage call says when it is asked about an incognito chat or one of its files. */
export const INCOGNITO_NOT_STORED_MESSAGE = 'Incognito chats aren’t saved, so this isn’t available in one.'

/**
 * An incognito chat and its files live in this page's memory only (lib/incognito.ts): the calls that store, copy,
 * share or read back chats and files refuse their ids before any request is made.
 */
function refuseIncognito(...ids: Array<string | null | undefined>): void {
  if (ids.some((id) => isIncognitoChatId(id) || isIncognitoFileId(id))) throw new ApiError(INCOGNITO_NOT_STORED_MESSAGE, 400)
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }

// ---------------------------------------------------------------------------
// Session: the site's server-side session, an HttpOnly
// cookie, plus the CSRF token from the session read. Sign-in is the site's
// Sign in with Chutes (a top-level navigation, lib/api-paths.ts); the backend
// creates the chat account at sign-in, and setting the PIN accepts the terms.
// ---------------------------------------------------------------------------

/** `GET /api/chat/session`. */
export interface ChatSession {
  signed_in: boolean
  csrf_token?: string | null
  user?: { id: string; chutes_user_id: string; chutes_username?: string | null } | null
  has_encryption_pin?: boolean
  chutes_connected?: boolean
  /** Whether the backend offers the web search tool. Absent means false. */
  web_search_enabled?: boolean
  /**
   * TEE models run end-to-end encrypted from this browser (lib/e2e): the backend relays ciphertext only. Absent means
   * false (the server's plaintext path).
   */
  e2e_inference?: boolean
  /** False: the server's plaintext model routes serve no TEE model (410). Absent means true. */
  plaintext_inference?: boolean
}

/**
 * Read the session. Keeps its CSRF token for writes (lib/auth.ts). A signed-out answer (or a 401) is
 * `{signed_in: false}`; anything else that fails throws.
 */
export async function getSession(): Promise<ChatSession> {
  const response = await publicFetch(CHAT_SESSION, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
  if (response.status === 401) return { signed_in: false }
  if (!response.ok) throw await toApiError(response, 'Failed to read your session')
  const session = await response.json() as ChatSession
  const signedIn = session?.signed_in === true
  return { ...session, signed_in: signedIn, csrf_token: signedIn && typeof session.csrf_token === 'string' ? session.csrf_token : null }
}

/** Where "Sign in with Chutes" goes (lib/api-paths.ts); the page navigates there. */
export function chutesSignInUrl(): string {
  return signInStartUrl()
}

/**
 * Test-only sign-in for a fake Chutes user (`POST /api/chat/test/login`). It sets the session cookie and answers like
 * the session read; the backend answers 404 unless CHAT_ENABLE_TEST_LOGIN is on in a development/test environment.
 */
export async function testLogin(username: string): Promise<void> {
  const response = await publicFetch(TEST_LOGIN, {
    method: 'POST',
    headers: JSON_HEADERS,
    credentials: 'same-origin',
    body: JSON.stringify({ username }),
  })
  if (!response.ok) {
    throw response.status === 404
      ? new ApiError('Test sign-in is not enabled on the backend (CHAT_ENABLE_TEST_LOGIN).', 404)
      : await toApiError(response, 'Test sign-in failed')
  }
  // A new session: its CSRF token, or a session read before the next write.
  const session = await response.json().catch(() => null) as ChatSession | null
  adoptReissuedSession(session?.csrf_token)
}

/**
 * Same-origin route that answers with `Clear-Site-Data: "cache", "storage"` (the chat Worker,
 * chat/worker/index.ts). The backend may send the same header on sign-out; this one works whatever the backend does.
 */
export const CLEAR_SITE_DATA_PATH = '/auth/clear-site-data'

/**
 * End the session at the site, clear local auth + keys (every registered cleanup runs, lib/session-cleanup.ts), then ask
 * the browser to drop this origin's caches and storage and the session cookie (Clear-Site-Data, from the chat Worker).
 * Resolves whether the site confirmed the sign-out (a 2xx, or a 401: no session was left); a sign-out it didn't confirm
 * after one more try is reported on /signin/ (`takeSignOutIncomplete`).
 */
export async function signOut(): Promise<boolean> {
  let ended = false
  try {
    // Replies, images and titles still generating are ended first, while the session their cancels need is still there.
    // Nothing they do may keep the session from ending.
    try {
      await cancelRunningCalls()
    } catch (err) {
      console.warn('Cancelling running calls before sign-out failed:', err)
    }
    ended = await endSiteSession()
  } finally {
    signOutIncomplete = !ended
    clearVideoJobs()
    auth.clearAuth()
    requestClearSiteData()
  }
  return ended
}

let signOutIncomplete = false

/** Whether the last sign-out in this tab wasn't confirmed by the site (once). */
export function takeSignOutIncomplete(): boolean {
  const incomplete = signOutIncomplete
  signOutIncomplete = false
  return incomplete
}

async function endSiteSession(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await auth.authFetch(SITE_LOGOUT, { method: 'POST' })
      if (response.ok || response.status === 401) return true
    } catch {
      // Network failure: try once more.
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

/** Fire-and-forget `Clear-Site-Data` (explicit sign-out only: it also wipes other tabs' storage). */
export function requestClearSiteData(): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  try {
    void fetch(CLEAR_SITE_DATA_PATH, { method: 'POST', credentials: 'same-origin', keepalive: true, cache: 'no-store' })
      .catch(() => {})
  } catch {
    // Best effort: the explicit cleanups already ran.
  }
}

// ---------------------------------------------------------------------------
// Encryption PIN (zero-knowledge: the PIN never leaves the browser)
// ---------------------------------------------------------------------------

export interface SetEncryptionPinResponse {
  success: boolean
  message: string
  chutes_user_id: string
  /** The fresh session's CSRF token, when the server sends it with the answer. */
  csrf_token?: string | null
}

/**
 * Store the PIN's salt + encrypted known value. A first-time set ends every earlier chat session of the account and
 * issues a fresh one for this browser (a new cookie), so the CSRF token is read again before the next write.
 */
export async function setEncryptionPin(params: {
  pinSalt: string
  testCiphertext: string
  testIv: string
  /** The KDF the session key was derived with; stored as `users.pin_kdf`. */
  pinKdf: PinKdfParams
}): Promise<SetEncryptionPinResponse> {
  const response = await auth.authFetch(PIN_SET, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      pin_salt: params.pinSalt,
      test_ciphertext: params.testCiphertext,
      test_iv: params.testIv,
      pin_kdf: params.pinKdf,
    }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to set your encryption PIN')
  const result: SetEncryptionPinResponse = await response.json()
  adoptReissuedSession(result.csrf_token)
  const previousUser = auth.getUser()
  if (previousUser) auth.updateUser({ ...previousUser, has_encryption_pin: true })
  return result
}

/** The server issued a fresh session (PIN set or reset): take its CSRF token, or read it before the next write. */
function adoptReissuedSession(csrfToken: unknown): void {
  if (typeof csrfToken === 'string' && csrfToken) auth.setCsrfToken(csrfToken)
  else auth.invalidateCsrfToken()
}

export interface ResetEncryptionPinResponse {
  success: boolean
  message: string
  deleted_chats?: number
  deleted_messages?: number
  deleted_files?: number
  storage_delete_failed_count?: number
  storage_s3_unconfigured?: boolean
  csrf_token?: string | null
}

/**
 * Forgotten PIN: the server wipes this account's chats, messages, private files and wrapped DEK, ends every other
 * chat session of the account and issues a fresh one for this browser. It spends this session's `pin_reset` step-up
 * (a fresh Chutes sign-in, lib/step-up.ts) and refuses without one (403 `step_up_required`).
 */
export async function resetEncryptionPin(): Promise<ResetEncryptionPinResponse> {
  const response = await auth.authFetch(PIN_RESET, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ confirm: true }),
  })
  if (!response.ok) throw await stepUpAwareError(response, 'Failed to reset your encryption PIN')
  const result: ResetEncryptionPinResponse = await response.json()
  adoptReissuedSession(result.csrf_token)
  return result
}

export interface PinVerifyData {
  chutes_user_id: string
  pin_salt?: string | null
  test_ciphertext?: string | null
  test_iv?: string | null
  /** The PIN KDF. Absent means PBKDF2-SHA256, 200k iterations. */
  pin_kdf?: PinKdfParams | null
}

// ---------------------------------------------------------------------------
// Step-up: a fresh Chutes sign-in before destructive key operations (PIN
// reset, PUT/DELETE /encryption/dek). The callback writes a single-use step-up
// for this session and purpose (5 minutes); the protected route spends it as
// soon as the request reaches it (even if the route then refuses), so callers
// read fresh state before starting a step-up.
// ---------------------------------------------------------------------------

/** What this browser started a step-up for. */
export type StepUpPurpose = 'pin_reset' | 'dek_rotate' | 'dek_delete' | 'account_delete'

/** The server's name for each purpose (lib/api-paths.ts). */
export const SERVER_STEP_UP_PURPOSE: Record<StepUpPurpose, ServerStepUpPurpose | 'account_delete'> = {
  pin_reset: 'pin_reset',
  dek_rotate: 'dek_rotate',
  dek_delete: 'dek_drop',
  account_delete: 'account_delete',
}

/** The server wants a (new) step-up for this operation: run the round-trip again. */
export class StepUpRequiredError extends ApiError {
  constructor(message = 'Confirm it’s you with Chutes, then try again.', status = 403, detail?: unknown) {
    super(message, status, detail)
    this.name = 'StepUpRequiredError'
  }
}

async function stepUpAwareError(response: Response, fallback: string): Promise<ApiError> {
  const error = await toApiError(response, fallback)
  const detail = error.detail
  const code = detail && typeof detail === 'object' ? (detail as { error?: unknown }).error : detail
  if ((response.status === 401 || response.status === 403) && typeof code === 'string' && /step.?up/i.test(code)) {
    const sentence = detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string'
      ? (detail as { message: string }).message
      : undefined
    return new StepUpRequiredError(sentence, response.status, detail)
  }
  return error
}

/**
 * `POST /api/chat/step-up/start {purpose}` (a write, so the session's CSRF token rides along): the IdP authorize URL of a
 * fresh sign-in for `purpose`, checked to be https on the IdP origin (UnsafeRedirectError otherwise). A cross-site link
 * can't start one: it would need the CSRF token.
 */
export async function startStepUp(purpose: StepUpPurpose): Promise<string> {
  const response = await auth.authFetch(STEP_UP_START, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ purpose: SERVER_STEP_UP_PURPOSE[purpose] }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to start the Chutes confirmation')
  const body = await response.json().catch(() => null) as { authorize_url?: unknown } | null
  return validateAuthUrl(body?.authorize_url)
}

/**
 * `POST /api/chat/test/step-up {purpose}` (development/test backends with CHAT_ENABLE_TEST_LOGIN only, 404
 * otherwise): the test-mode stand-in for the IdP round trip; writes this session's step-up.
 */
export async function testStepUp(purpose: StepUpPurpose): Promise<void> {
  const response = await auth.authFetch(TEST_STEP_UP, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ purpose: SERVER_STEP_UP_PURPOSE[purpose] }),
  })
  if (!response.ok) throw await toApiError(response, 'Test-mode confirmation failed')
}

export interface DeleteAccountResponse {
  success: boolean
  message: string
  deleted_chats?: number
  deleted_messages?: number
  deleted_files?: number
  /** Stored files the server could not delete with the answer; its cleanup removes them. */
  storage_delete_failed_count?: number
}

/**
 * Delete the chat account: the server deletes everything the chat stores for it (chats, files, shared links, settings,
 * the PIN and the wrapped key), ends its sessions on every device and expires this browser's cookies. It spends this
 * session's `account_delete` step-up (a fresh Chutes sign-in, lib/step-up.ts) and refuses without one (403
 * `step_up_required`). The Chutes account and its balance stay. Any 200 means the account is deleted.
 */
export async function deleteAccount(): Promise<DeleteAccountResponse> {
  const response = await auth.authFetch(ACCOUNT_DELETE, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ confirm: true }),
  })
  if (!response.ok) throw await stepUpAwareError(response, 'Failed to delete your chat account')
  // The status is the answer: a body that can't be read changes nothing.
  return response.json().catch(() => ({ success: true, message: '' }))
}

export async function getPinVerifyData(): Promise<PinVerifyData> {
  const response = await auth.authFetch(PIN_VERIFY_DATA)
  if (!response.ok) throw await toApiError(response, 'Failed to load PIN verification data')
  return response.json()
}

// ---------------------------------------------------------------------------
// Wrapped DEK (encryption v2). Derive/wrap/unwrap is client-side; the
// backend only persists the opaque bundle.
// ---------------------------------------------------------------------------

export interface WrappedDekBundle {
  wrapped_dek: string // base64
  dek_salt: string // base64
  dek_iterations: number
  dek_kdf: string
  /** SHA-256 hex of wrapped_dek; echo it as `prev_fingerprint` to rotate (CAS). */
  fingerprint?: string
}

/**
 * The server rejected an enroll/rotate because another tab already wrote a
 * different bundle. Carries the canonical bundle so the caller can adopt it.
 */
export class WrappedDekConflictError extends Error {
  constructor(
    public readonly kind: 'already_enrolled' | 'stale_rotation',
    public readonly current: WrappedDekBundle | null,
  ) {
    super(kind === 'already_enrolled'
      ? 'Another session enrolled an encryption key first.'
      : 'The encryption key bundle changed since this tab last read it.')
    this.name = 'WrappedDekConflictError'
  }
}

function extractConflict(
  body: { detail?: unknown },
  kind: 'already_enrolled' | 'stale_rotation',
): WrappedDekConflictError | null {
  const detail = body.detail
  if (!detail || typeof detail !== 'object') return null
  if ((detail as { error?: string }).error !== kind) return null
  return new WrappedDekConflictError(kind, (detail as { current?: WrappedDekBundle | null }).current ?? null)
}

/** The bundle, or null when the user has not enrolled yet. */
export async function getWrappedDek(): Promise<WrappedDekBundle | null> {
  const response = await auth.authFetch(`${config.API_URL}/encryption/dek`)
  if (response.status === 404) return null
  if (!response.ok) throw await toApiError(response, `Failed to fetch wrapped DEK: ${response.status}`)
  return response.json()
}

export async function enrollWrappedDek(bundle: WrappedDekBundle): Promise<void> {
  const response = await auth.authFetch(`${config.API_URL}/encryption/dek`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(bundle),
  })
  if (response.status === 409) {
    const conflict = extractConflict(await parseErrorDetail(response), 'already_enrolled')
    if (conflict) throw conflict
    throw new ApiError('Failed to enroll wrapped DEK: 409', 409)
  }
  if (!response.ok) throw await toApiError(response, `Failed to enroll wrapped DEK: ${response.status}`)
}

/**
 * The step-up an operation spends. It is a server-side row for this session and purpose (written by the IdP
 * callback), so nothing is sent for it; the argument keeps the encryption service's contract (pinned by
 * lib/encryption.test.ts).
 */
export type StepUpReference = string

/**
 * `PUT /encryption/dek` (compare-and-swap on `prev_fingerprint`). Spends this session's `dek_rotate` step-up
 * (lib/step-up.ts); refused without one.
 */
export async function rotateWrappedDek(
  bundle: WrappedDekBundle & { prev_fingerprint: string },
  _stepUp?: StepUpReference,
): Promise<void> {
  const response = await auth.authFetch(`${config.API_URL}/encryption/dek`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(bundle),
  })
  if (response.status === 409) {
    const conflict = extractConflict(await parseErrorDetail(response), 'stale_rotation')
    if (conflict) throw conflict
    throw new ApiError('Failed to rotate wrapped DEK: 409', 409)
  }
  if (!response.ok) throw await stepUpAwareError(response, `Failed to rotate wrapped DEK: ${response.status}`)
}

/**
 * Drop the bundle (`?confirm=drop-v2`); refused server-side while ciphertext exists. Spends this session's
 * `dek_drop` step-up.
 */
export async function deleteWrappedDek(_stepUp?: StepUpReference): Promise<void> {
  const response = await auth.authFetch(`${config.API_URL}/encryption/dek?confirm=drop-v2`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) {
    throw await stepUpAwareError(response, `Failed to delete wrapped DEK: ${response.status}`)
  }
}


// ---------------------------------------------------------------------------
// Balance + models
// ---------------------------------------------------------------------------

/** The user's Chutes balance: every model call is billed to it. */
export interface ChutesBalance {
  connected: boolean
  /** Null when unknown (not connected, or Chutes couldn't be reached). */
  balance_usd: number | null
  username?: string | null
  top_up_url: string
  reconnect_needed?: boolean
}

export async function getChutesBalance(): Promise<ChutesBalance> {
  const response = await auth.authFetch(`${config.API_URL}/chutes/balance`)
  if (!response.ok) throw await toApiError(response, 'Failed to read your Chutes balance')
  return response.json()
}

const MODEL_CACHE_TTL_MS = 5 * 60_000
let modelCache: { at: number; promise: Promise<ModelInfo[]> } | null = null

/**
 * `GET /models`: every chat model in the llm.chutes.ai catalog (all billed
 * to the user). Cached for a few minutes; a failed fetch isn't cached.
 */
export function getAvailableModels(options: { force?: boolean } = {}): Promise<ModelInfo[]> {
  if (!options.force && modelCache && Date.now() - modelCache.at < MODEL_CACHE_TTL_MS) {
    return modelCache.promise
  }
  const promise = (async () => {
    const response = await auth.authFetch(`${config.API_URL}/models`)
    if (!response.ok) throw await toApiError(response, 'Failed to load the model list')
    const data = await response.json()
    return Array.isArray(data?.models) ? (data.models as ModelInfo[]) : []
  })()
  modelCache = { at: Date.now(), promise }
  promise.catch(() => {
    if (modelCache?.promise === promise) modelCache = null
  })
  return promise
}

/** Test hook: forget the cached model list. */
export function clearModelCache(): void {
  modelCache = null
}

/** `GET /models/utilization`: model id → 0..1. Failures degrade to `{}`. */
export async function getModelUtilization(): Promise<Record<string, number>> {
  const response = await auth.authFetch(`${config.API_URL}/models/utilization`)
  if (!response.ok) return {}
  const data = await response.json().catch(() => ({}))
  return (data && typeof data === 'object' && data.utilization) || {}
}

// ---------------------------------------------------------------------------
// User settings
// ---------------------------------------------------------------------------

export interface UserSettings {
  /** v2 ciphertext of the user's custom instructions (nullable). */
  custom_instructions_encrypted?: string | null
  custom_instructions_iv?: string | null
  custom_instructions_enc_version?: number | null
  default_model_settings?: ChatModelSettings | null
  model_presets?: Record<string, ModelSamplingPreset> | null
  favorite_models?: string[] | null
  chat_ui_settings?: ChatUISettings | null
  context_defaults?: ContextDefaults | null
}

export async function getUserSettings(): Promise<UserSettings> {
  const response = await auth.authFetch(`${config.API_URL}/users/me/settings`)
  if (!response.ok) throw await toApiError(response, 'Failed to load your settings')
  return response.json()
}

/** `PUT /users/me/settings` with any subset of the fields. */
export async function updateUserSettings(settings: Partial<UserSettings>): Promise<UserSettings> {
  const response = await auth.authFetch(`${config.API_URL}/users/me/settings`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(settings),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to save your settings')
  return response.json()
}

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

/** A chat-list row. The title is ciphertext (v3, under the user's DEK, bound to the chat). */
export interface ChatListItem {
  id: string
  title_encrypted?: string | null
  title_iv?: string | null
  title_enc_version?: number | null
  model_settings?: ChatModelSettings | null
  active_message_id?: string | null
  parent_chat_id?: string | null
  fork_message_id?: string | null
  created_at?: string | null
  updated_at?: string | null
  last_activity?: string | null
}

/** `GET /chats/{id}`: a chat row plus the summary, stats and system prompt. */
export interface ChatDetail extends ChatListItem {
  cached_summary_encrypted?: string | null
  cached_summary_iv?: string | null
  cached_summary_salt?: string | null
  cached_summary_message_ids?: string[] | null
  cached_summary_enc_version?: number | null
  last_context_stats?: ChatContextStats | null
  system_prompt_encrypted?: string | null
  system_prompt_iv?: string | null
  system_prompt_enc_version?: number | null
}

/** The enc_version of every write (lib/encryption.ts ENC_VERSION; repeated to avoid an import cycle). */
type WriteEncVersion = 3

/** A v3 encrypted title/system-prompt payload as the chat endpoints take it. */
export interface EncryptedTitle {
  title_encrypted: string
  title_iv: string
  title_enc_version: WriteEncVersion
}

export interface EncryptedSystemPrompt {
  system_prompt_encrypted: string
  system_prompt_iv: string
  system_prompt_enc_version: WriteEncVersion
}

/** `GET /chats/?skip&limit`, newest activity first. */
export async function getChats(params: { skip?: number; limit?: number } = {}): Promise<ChatListItem[]> {
  const query = new URLSearchParams()
  if (params.skip != null) query.set('skip', String(params.skip))
  if (params.limit != null) query.set('limit', String(params.limit))
  const suffix = query.toString() ? `?${query}` : ''
  const response = await auth.authFetch(`${config.API_URL}/chats/${suffix}`)
  if (!response.ok) throw await toApiError(response, 'Failed to load your chats')
  return response.json()
}

/**
 * `POST /chats/`: an empty, untitled chat (no initial messages). The title
 * binds the chat id, so it is set afterwards with updateChatTitle.
 */
export async function createChat(params: {
  model_settings?: ChatModelSettings | null
} = {}): Promise<ChatDetail> {
  const response = await auth.authFetch(`${config.API_URL}/chats/`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(params),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to create the chat')
  return response.json()
}

export async function getChat(chatId: string): Promise<ChatDetail> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}`)
  if (!response.ok) throw await toApiError(response, 'Failed to load the chat')
  return response.json()
}

/** `PATCH /chats/{id}/title`. Null fields clear the title. */
export async function updateChatTitle(
  chatId: string,
  title: EncryptedTitle | { title_encrypted: null; title_iv: null; title_enc_version: WriteEncVersion },
): Promise<ChatListItem> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/title`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(title),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to rename the chat')
  return response.json()
}

/** `PUT /chats/{id}/system-prompt`; `null` clears it. */
export async function updateChatSystemPrompt(
  chatId: string,
  prompt: EncryptedSystemPrompt | null,
): Promise<ChatDetail> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/system-prompt`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(prompt),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to save the system prompt')
  return response.json()
}

export async function deleteChat(chatId: string): Promise<void> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' })
  if (!response.ok) throw await toApiError(response, 'Failed to delete the chat')
}

/**
 * `POST /chats/{id}/duplicate`: the whole tree, ciphertext copied as-is.
 * The copies are still bound to the source chat: lib/chat-copy.ts
 * rebinds them (`reencryptMessages`) before the copy is used.
 */
export async function duplicateChat(chatId: string): Promise<ChatDetail> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/duplicate`, {
    method: 'POST',
    headers: JSON_HEADERS,
  })
  if (!response.ok) throw await toApiError(response, 'Failed to duplicate the chat')
  return response.json()
}

/**
 * `POST /chats/{id}/fork`: a new chat holding only the path from the root
 * to `messageId` (ancestors plus that message), with that copy active.
 * The copies need rebinding to the new chat (lib/chat-copy.ts), as for
 * duplicateChat.
 */
export async function forkChat(chatId: string, messageId: string): Promise<ChatDetail> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/fork`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ message_id: messageId }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to fork the chat')
  return response.json()
}

export interface UpdateModelSettingsResult {
  /** True when the change invalidated the chat's cached summary server-side. */
  cached_summary_cleared?: boolean
  model_settings?: ChatModelSettings | null
  [key: string]: unknown
}

/** `PATCH /chats/{id}/model-settings` (replaces the whole object). */
export async function updateChatModelSettings(
  chatId: string,
  modelSettings: ChatModelSettings | null,
): Promise<UpdateModelSettingsResult> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/model-settings`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(modelSettings),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to save the chat settings')
  return response.json()
}

export async function deleteChatModelSettings(chatId: string): Promise<UpdateModelSettingsResult> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/model-settings`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toApiError(response, 'Failed to reset the chat settings')
  return response.json().catch(() => ({}))
}

/**
 * `PATCH /chats/{id}/cached-summary`. `invalidate_snapshot` is true for a
 * summary that was never in a send's snapshot (Summarize now) and false for
 * the automatic save of the summary a stream just delivered.
 */
export async function updateChatCachedSummary(chatId: string, data: {
  encrypted_content: string
  iv: string
  salt: string
  message_ids: string[]
  enc_version: number
  invalidate_snapshot: boolean
}): Promise<unknown> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/cached-summary`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(data),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to save the chat summary')
  return response.json().catch(() => ({}))
}

export async function deleteChatCachedSummary(chatId: string): Promise<unknown> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/chats/${encodeURIComponent(chatId)}/cached-summary`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toApiError(response, 'Failed to delete the chat summary')
  return response.json().catch(() => ({}))
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface CachedSummary {
  text: string
  message_ids: string[]
}

export type GeneratedSummary = CachedSummary

/** Context stats as `/send` reports them (summary text included, in flight only). */
export type SendMessageContextStats = ChatContextStats

export interface StoreMessageResult {
  id: string
  status?: string
  has_siblings?: boolean
  is_fork?: boolean
  parent_message_id?: string | null
  active_message_id?: string | null
}

export interface SendMessageStreamStartMeta {
  generationId: string
  userMessageId: string
  assistantMessageId: string
  parentMessageId?: string
}

export interface SendMessageChunkMeta {
  generationId: string
  assistantMessageId: string
  chunkIndex: number
}

export interface SendMessageDoneMeta extends SendMessageStreamStartMeta {
  chunkCount?: number
  finishReason?: string
}

export interface DeleteMessageResult {
  message: string
  new_active_message_id: string | null
  switched_to_sibling?: boolean
}

export interface DeleteSiblingsResult {
  message: string
  deleted_count: number
  total_messages_deleted: number
  new_active_message_id: string | null
}

export interface DeleteMessagesBatchResult {
  message: string
  /** Deepest first: the order the deletes ran in on the server. */
  deleted_message_ids: string[]
  /** Listed ids that are not (or no longer) in the chat; left alone. */
  missing_message_ids: string[]
  new_active_message_id: string | null
}

export interface ActivateRerollResult {
  status: string
  activated_id: string
  active_message_id: string
}

/** One stored message row as the read endpoints return it. */
export interface EncryptedMessageRow {
  id: string
  sender: 'user' | 'assistant'
  model?: string | null
  encrypted_content: string
  iv: string
  salt: string
  enc_version?: number | null
  timestamp: string
  is_edited?: boolean
  parent_message_id?: string | null
  has_siblings?: boolean
  is_fork?: boolean
  context_event?: ContextEvent | null
}

export interface EncryptedMessagesResult {
  messages: EncryptedMessageRow[]
  active_message_id: string | null
}

export interface SiblingRow {
  id: string
  sender: 'user' | 'assistant'
  timestamp: string
  is_on_active_path: boolean
  is_original: boolean
  is_fork: boolean
  has_children: boolean
  encrypted_content: string
  iv: string
  salt: string
  enc_version?: number | null
  model?: string | null
}

export interface RerollsResult {
  rerolls: SiblingRow[]
  current_message_id: string
  parent_message_id?: string | null
}

export interface SiblingsBatchEntry {
  parent_id: string | null
  siblings: SiblingRow[]
}

export interface MessageTreeMetadataNode {
  id: string
  parent_id: string | null
  sender: 'user' | 'assistant'
  model?: string | null
  timestamp: string
  is_on_active_path: boolean
  has_siblings: boolean
  is_fork: boolean
  content_length: number
}

export interface MessageTreeMetadataResponse {
  chat_id: string
  active_message_id: string | null
  total_messages: number
  messages: MessageTreeMetadataNode[]
  /** The server capped the list (very large chats): later messages are missing. */
  truncated?: boolean
}

export interface MessageContentPayload {
  id: string
  encrypted_content: string
  iv: string
  salt: string
  enc_version?: number | null
  context_event?: ContextEvent | null
}

export interface BatchLastMessage {
  id: string
  sender: 'user' | 'assistant'
  encrypted_content: string
  iv: string
  salt: string
  enc_version?: number | null
  timestamp: string
}

/** Most messages one `/messages/batch/reencrypt` call takes. */
export const REENCRYPT_BATCH_MAX = 500

/**
 * `POST /messages/batch/reencrypt`: replace copied messages'
 * ciphertext with the same plaintext bound to the new chat. Not an edit:
 * `is_edited`, the tree and the cached summary stay as they are. Every id
 * must be a message of `chatId`.
 */
export async function reencryptMessages(chatId: string, messages: Array<{
  id: string
  encrypted_content: string
  iv: string
  enc_version: number
}>): Promise<{ updated: number }> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/messages/batch/reencrypt`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ chat_id: chatId, messages: messages.map((m) => ({ ...m, salt: '' })) }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to save the copied messages')
  return response.json()
}

export interface UpdateMessageResult {
  id: string
  is_edited: boolean
}

/**
 * `POST /messages/store`. The caller encrypts; `enc_version` is always 3.
 * `client_id` (a UUID the client already uses as the graph node id) makes
 * the store idempotent and becomes the server id. It is required: the
 * ciphertext's associated data names the message id, so a row stored
 * under any other id would never decrypt, and that is refused here.
 */
export async function storeMessage(params: {
  chatId: string
  sender: 'user' | 'assistant'
  encryptedContent: string
  iv: string
  salt: string
  enc_version: number
  model?: string
  parent_message_id?: string
  is_reroll?: boolean
  activate_reroll?: boolean
  order_index?: number
  context_event?: ContextEvent
  generation_id?: string
  client_id?: string
  timestamp?: string
  /** Files (attachments, generated images) to link to this message and chat. */
  file_ids?: string[]
}): Promise<StoreMessageResult> {
  if (!params.client_id) throw new Error('storeMessage: client_id is required (the ciphertext names the message id)')
  refuseIncognito(params.chatId, ...(params.file_ids ?? []))
  const response = await fetchWithRateLimitRetry(() => auth.authFetch(`${config.API_URL}/messages/store`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      chat_id: params.chatId,
      sender: params.sender,
      encrypted_content: params.encryptedContent,
      iv: params.iv,
      salt: params.salt,
      enc_version: params.enc_version,
      model: params.model,
      parent_message_id: params.parent_message_id,
      is_reroll: params.is_reroll || false,
      activate_reroll: params.activate_reroll || false,
      order_index: params.order_index,
      context_event: params.context_event,
      generation_id: params.generation_id,
      client_id: params.client_id,
      timestamp: params.timestamp,
      ...(params.file_ids && params.file_ids.length > 0 ? { file_ids: params.file_ids } : {}),
    }),
  }))
  if (!response.ok) throw await toApiError(response, 'Failed to save the message')
  const result: StoreMessageResult = await response.json()
  if (result.id !== params.client_id) {
    throw new ApiError('The server stored the message under another id, so it could not be decrypted.', 409)
  }
  return result
}

/**
 * Bulk writes (browser-side chat copies, share imports) may meet the
 * per-user rate limit on /messages/store: wait as the server asks
 * (`Retry-After`, capped) and try again a few times.
 */
async function fetchWithRateLimitRetry(request: () => Promise<Response>, attempts = 4): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await request()
    if (response.status !== 429 || attempt >= attempts - 1) return response
    const retryAfter = Number(response.headers.get('Retry-After'))
    const delayMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * (attempt + 1), 30_000)
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

// ---- SSE ------------------------------------------------------------------

export type GenerationErrorKind =
  | 'rate_limited'
  | 'model_unavailable'
  | 'model_not_found'
  | 'context_too_long'
  | 'bad_request'
  | 'upstream_error'
  | 'chutes_billing_required' // Chutes not connected / needs reconnecting (HTTP 402 before the stream)
  | 'chutes_balance' // Chutes answered 402: balance too low
  | 'chutes_auth' // Chutes rejected the user's token

export type SseErrorKind =
  | 'summarization_failed'
  | 'stream_incomplete'
  /** An end-to-end encrypted reply failed its integrity checks (lib/e2e/v1-stream.ts): discarded, never kept. */
  | 'e2e_stream_corrupt'
  | 'aborted'
  | 'empty_response'
  | 'reasoning_exhausted'
  | GenerationErrorKind
  | undefined

// Shown only when a classified error arrives without text; the server's own
// sentence carries the specifics and wins.
const GENERATION_ERROR_FALLBACKS: Record<GenerationErrorKind, string> = {
  rate_limited: 'The model is overloaded right now. Wait a few seconds and try again, or switch models.',
  model_unavailable: 'The model is temporarily unavailable. Try again in a minute, or switch models.',
  model_not_found: 'This model is no longer available. Switch to a different model.',
  context_too_long:
    'This chat is too long for the model. Lower Max Context Tokens or Max Response Tokens in AI settings, turn on summarization, or switch to a model with a larger context window.',
  bad_request: 'The model rejected the request.',
  upstream_error: 'The model returned an error. Try again in a moment.',
  chutes_billing_required:
    "This app can't bill your Chutes account right now. Sign out and sign in with Chutes again.",
  chutes_balance: 'Your Chutes balance is too low. Add funds on chutes.ai to keep chatting.',
  chutes_auth: "Chutes didn't accept your account for this request. Sign out and sign in with Chutes again.",
}

/** Map an SSE error to a user-facing message; falls back to the raw text. */
export function formatSseError(error: string, kind?: SseErrorKind): string {
  switch (kind) {
    case 'summarization_failed':
      return 'Context summarization failed. Try a different summarization model or a shorter context window.'
    case 'rate_limited':
    case 'model_unavailable':
    case 'model_not_found':
    case 'context_too_long':
    case 'bad_request':
    case 'upstream_error':
    case 'chutes_billing_required':
    case 'chutes_balance':
    case 'chutes_auth':
      return error || GENERATION_ERROR_FALLBACKS[kind]
    default:
      return error
  }
}

/** Kinds that mean "the user's Chutes account can't pay": show the balance UI. */
export function isChutesBillingKind(kind: SseErrorKind): boolean {
  return kind === 'chutes_balance' || kind === 'chutes_auth' || kind === 'chutes_billing_required'
}

/** The tools the user turned on for a turn (offered only to models the catalog says can call tools). Web search runs in
 * the end-to-end encrypted tool loop (lib/e2e/send.ts); /send takes only the image tool. */
export interface SendTools {
  web_search?: boolean
  generate_image?: boolean
  /** The image tool's models (ids from GET /models/images); unset = the server's default of each kind. */
  image_model?: string
  image_edit_model?: string
}

/** `{type: "tool_status"}` frame. For generate_image, `query` is the prompt. */
export interface ToolStatusFrame {
  tool: 'web_search' | 'generate_image'
  query?: string
  status: 'running' | 'done' | 'error'
  /** On error: a sentence, and its kind (chutes_balance, chutes_auth, rate_limited, …). Never fatal. */
  error?: string
  kind?: string
}

/** `{type: "image"}` frame: one generated image, base64 (encrypted and uploaded by the browser). */
export interface ImageFrame {
  b64: string
  mime: string
  model: string
  prompt: string
  width?: number
  height?: number
  edit_of?: string
}

export interface CitationSource {
  url: string
  title?: string
  snippet?: string
}

export interface SendMessageParams {
  chatId: string
  message: string
  /** Strings, or OpenAI content parts for messages with attachments (lib/send-history.ts). */
  messageHistory: SendHistoryEntry[]
  model: string
  temperature?: number
  maxTokens: number
  samplingParams?: {
    top_p?: number
    top_k?: number
    min_p?: number
    repetition_penalty?: number
    frequency_penalty?: number
    presence_penalty?: number
  }
  /** undefined = model default; false explicitly disables reasoning. */
  enableThinking?: boolean
  isReroll?: boolean
  /** Continue the last assistant message instead of generating a new one. */
  continueFinalMessage?: boolean
  cachedSummary?: CachedSummary
  /** Custom instructions + chat system prompt, composed in the browser. */
  systemPrompt?: string | null
  /** Tools for this turn (web search, image generation). */
  tools?: SendTools
  /** An incognito chat's model settings: `/messages/send` names no chat for it and takes its context settings. */
  chatSettings?: ChatModelSettings | null
  signal?: AbortSignal
  onStart?: (meta?: SendMessageStreamStartMeta) => void
  onToolStatus?: (frame: ToolStatusFrame) => void
  onCitations?: (sources: CitationSource[]) => void
  onImage?: (frame: ImageFrame) => void
  /** The reply runs end-to-end encrypted (lib/e2e): the instance that serves it and its verdict. */
  onE2E?: (record: E2ERecord) => void
  /** A web search VM the turn's search went to (lib/websearch), verified first. */
  onSearchVm?: (record: SearchVmRecord) => void
  onContextStats?: (stats: SendMessageContextStats) => void
  onChunk: (chunk: string, meta?: SendMessageChunkMeta) => void
  onDone: (fullResponse: string, meta?: SendMessageDoneMeta) => void
  /**
   * `kind === 'stream_incomplete'`: the stream ended without a `done`
   * frame; `partial` holds what arrived. `kind === 'aborted'`: the caller's
   * signal fired (the generation is cancelled on the server too), or the
   * stream ended with a `cancelled` frame (cancelled elsewhere; `partial`
   * holds what arrived).
   */
  onError: (error: string, kind?: SseErrorKind, partial?: string) => void
}

/** Whether this browser runs inference end-to-end encrypted (the session's `e2e_inference`; absent means no). */
export function e2eInferenceOn(): boolean {
  return auth.getUser()?.e2e_inference === true
}

/** The sentence for a TEE model that can't run end-to-end encrypted in this release (never sent in plaintext). */
export const E2E_MODEL_NOT_SUPPORTED_MESSAGE =
  "This model can't run end-to-end encrypted in this version of Chutes Chat. Nothing was sent. Pick another model, or reload the page."

/**
 * Where a model call goes when E2E inference is on: the model's chute from the bundle (lib/e2e/models.ts), or the
 * server's plaintext path only for a model the catalog lists as not TEE. A TEE model the bundle doesn't name, or
 * a model whose kind can't be read, is refused: a TEE chat never falls back to plaintext. Null when E2E is off.
 */
export async function e2eRouteFor(model: string): Promise<{ chuteId: string } | { refused: string } | null> {
  if (!e2eInferenceOn()) return null
  const chuteId = e2eChuteFor(model)
  if (chuteId) return { chuteId }
  let models: ModelInfo[]
  try {
    models = await getAvailableModels()
  } catch {
    return { refused: "Couldn't load the model list. Nothing was sent. Try again in a moment." }
  }
  const info = models.find((entry) => entry.id === model)
  if (info && info.confidential_compute !== true) return null
  return { refused: E2E_MODEL_NOT_SUPPORTED_MESSAGE }
}

/**
 * `POST /messages/send` as SSE (fetch + ReadableStream). Frames are
 * `start` / `chunk` / `done` / `error` / `cancelled`;
 * keepalive comments are ignored. Never throws: every failure is reported
 * through `onError`.
 */
export async function sendMessage(params: SendMessageParams): Promise<void> {
  // TEE models with E2E inference on: the browser runs the turn itself, end to end encrypted (lib/e2e/send.ts).
  const route = await e2eRouteFor(params.model)
  if (route && 'refused' in route) {
    params.onError(route.refused, 'model_unavailable')
    return
  }
  if (route) {
    const { sendMessageE2E } = await import('./e2e/send')
    return sendMessageE2E(params, route.chuteId)
  }
  // The backend runs the generation under this id, so a Stop can cancel it before the `start` frame names it.
  const ownId = newRunId()
  const body = JSON.stringify({
    // An incognito chat has no row: the send says so and carries the chat's context settings instead of its id.
    ...(isIncognitoChatId(params.chatId)
      ? { incognito: true, model_settings: incognitoContextSettings(params.chatSettings) }
      : { chat_id: params.chatId }),
    generation_id: ownId,
    message: params.message,
    message_history: params.messageHistory,
    model: params.model,
    ...(params.temperature !== undefined && { temperature: params.temperature }),
    max_tokens: params.maxTokens,
    ...(params.samplingParams && {
      top_p: params.samplingParams.top_p,
      top_k: params.samplingParams.top_k,
      min_p: params.samplingParams.min_p,
      repetition_penalty: params.samplingParams.repetition_penalty,
      frequency_penalty: params.samplingParams.frequency_penalty,
      presence_penalty: params.samplingParams.presence_penalty,
    }),
    ...(params.enableThinking !== undefined && { enable_thinking: params.enableThinking }),
    ...(params.isReroll && { is_reroll: true }),
    ...(params.continueFinalMessage && { continue_final_message: true }),
    ...(params.cachedSummary && { cached_summary: params.cachedSummary }),
    system_prompt: params.systemPrompt ?? null,
    // Web search runs only in the browser's end-to-end encrypted tool loop (lib/e2e/send.ts), so /send never asks for it.
    ...(params.tools?.generate_image
      ? {
          tools: {
            generate_image: true,
            ...(params.tools.image_model ? { image_model: params.tools.image_model } : {}),
            ...(params.tools.image_edit_model ? { image_edit_model: params.tools.image_edit_model } : {}),
          },
        }
      : {}),
  })
  if (modelRequestTooLarge(body)) {
    params.onError(REQUEST_TOO_LARGE_MESSAGE)
    return
  }

  // A send the caller stops is ended on the server too: behind Cloud Run the fetch abort never reaches the backend, so
  // the reply would keep generating (and billing). The stop is the caller's signal and shows at once; the fetch has its
  // own controller. The cancel names `ownId` and goes out once the response's headers are in (the backend registers
  // the run before it sends them; a cancel before that would find nothing). If the `start` frame hasn't come yet, the
  // stream is read on, unseen, in case it names another id (cancelled too); the backend ends it within about a second
  // of the cancel, and CANCEL_WAIT_MS bounds the wait.
  if (params.signal?.aborted) {
    params.onError('aborted', 'aborted')
    return
  }
  const transport = new AbortController()
  let headersIn = false
  let started = false
  let startId: string | undefined
  let stopped = false
  let finished = false
  let wait: ReturnType<typeof setTimeout> | undefined
  const cancels = new Map<string, Promise<void>>()
  let settle!: () => void
  const settled = new Promise<void>((resolve) => { settle = resolve })
  let cancelled!: () => void
  const cancelDone = new Promise<void>((resolve) => { cancelled = resolve })

  // Every callback is delivered at most until the first terminal one (done, error, cancelled, or the stop).
  const live = () => !stopped && !finished
  const finish = (deliver: () => void) => {
    if (finished) return
    finished = true
    try {
      deliver()
    } finally {
      settle()
    }
  }
  // Each id is cancelled once, retried until the backend answers (cancelUntilAnswered).
  const cancel = (id: string) => {
    if (!cancels.has(id)) cancels.set(id, cancelUntilAnswered({ generation_id: id }, Date.now() + CANCEL_WAIT_MS))
  }
  // Sign-out waits for this: the cancels sent so far have been answered (or given up), or none was needed.
  const cancelsAnswered = () => {
    void Promise.allSettled([...cancels.values()]).then(cancelled)
  }
  const endTransport = () => {
    clearTimeout(wait)
    transport.abort()
  }
  const stop = () => {
    if (stopped || finished) return
    stopped = true
    // The cancel goes out before the page hears of the stop, so a throwing onError can't hold it back.
    if (headersIn) {
      cancel(startId ?? ownId)
      cancelsAnswered()
    }
    if (started) endTransport()
    else wait = setTimeout(endTransport, CANCEL_WAIT_MS)
    finish(() => params.onError('aborted', 'aborted'))
  }
  const running: RunningCall = { stop, cancelled: cancelDone }
  runningCalls.add(running)
  params.signal?.addEventListener('abort', stop, { once: true })

  const read = async () => {
    let response: Response
    try {
      response = await auth.authFetch(`${config.API_URL}/messages/send`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body,
        signal: transport.signal,
      })
    } catch (error) {
      finish(() => params.onError(error instanceof Error ? error.message : 'Failed to send message'))
      return
    }
    headersIn = true
    if (stopped && response.ok) {
      cancel(ownId)
      cancelsAnswered()
    }

    if (!response.ok) {
      const apiError = await toApiError(response, 'Failed to send message')
      // 402 before the stream: the Chutes account isn't connected or needs
      // reconnecting (billing is mandatory for every model).
      finish(() => params.onError(apiError.message, response.status === 402 ? 'chutes_billing_required' : undefined))
      return
    }

    const reader = response.body?.getReader()
    if (!reader) {
      finish(() => params.onError('No response body'))
      return
    }
    const decoder = new TextDecoder()

    let accumulated = ''
    let completedProperly = false
    let startMeta: SendMessageStreamStartMeta | undefined

    try {
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          let event: Record<string, unknown>
          try {
            event = JSON.parse(line.slice(6))
          } catch {
            continue
          }
          if (event.type === 'start') {
            startMeta = event.generation_id && event.user_message_id && event.assistant_message_id
              ? {
                  generationId: String(event.generation_id),
                  userMessageId: String(event.user_message_id),
                  assistantMessageId: String(event.assistant_message_id),
                  parentMessageId: typeof event.parent_message_id === 'string' ? event.parent_message_id : undefined,
                }
              : undefined
            started = true
            if (typeof event.generation_id === 'string' && event.generation_id) startId = event.generation_id
            if (stopped) {
              // Stopped before this frame: its id is the one cancelled already, or another one to cancel as well.
              if (startId) cancel(startId)
              endTransport()
              return
            }
            if (event.context_stats && params.onContextStats) {
              params.onContextStats(event.context_stats as SendMessageContextStats)
            }
            params.onStart?.(startMeta)
          } else if (event.type === 'cancelled') {
            // The generation was cancelled (from another tab, or this one's Stop while still reading): the last frame,
            // with no `done`. Like a Stop here: what arrived stays, no error.
            completedProperly = true
            finish(() => params.onError('aborted', 'aborted', accumulated))
            endTransport()
            return
          } else if (!live()) {
            continue
          } else if (event.type === 'context_stats' && event.context_stats && params.onContextStats) {
            params.onContextStats(event.context_stats as SendMessageContextStats)
          } else if (event.type === 'tool_status') {
            const tool = event.tool === 'generate_image' ? 'generate_image' : event.tool === 'web_search' ? 'web_search' : null
            const status = event.status === 'running' || event.status === 'done' ? event.status : 'error'
            if (tool) {
              params.onToolStatus?.({
                tool,
                status,
                ...(typeof event.query === 'string' && event.query ? { query: event.query } : {}),
                ...(typeof event.error === 'string' && event.error ? { error: event.error } : {}),
                ...(typeof event.kind === 'string' && event.kind ? { kind: event.kind } : {}),
              })
            }
          } else if (event.type === 'citations') {
            // The same sanitising as stored payloads: http(s) links
            // only, so a crafted frame can't render a javascript: link live.
            params.onCitations?.(sanitizeCitations(event.sources) ?? [])
          } else if (event.type === 'image') {
            if (typeof event.b64 === 'string' && event.b64) {
              params.onImage?.({
                b64: event.b64,
                mime: typeof event.mime === 'string' && event.mime ? event.mime : 'image/png',
                model: typeof event.model === 'string' ? event.model : '',
                prompt: typeof event.prompt === 'string' ? event.prompt : '',
                ...(typeof event.width === 'number' ? { width: event.width } : {}),
                ...(typeof event.height === 'number' ? { height: event.height } : {}),
                ...(typeof event.edit_of === 'string' && event.edit_of ? { edit_of: event.edit_of } : {}),
              })
            }
          } else if (event.type === 'chunk') {
            const content = typeof event.content === 'string' ? event.content : ''
            accumulated += content
            const chunkMeta = event.generation_id && event.assistant_message_id && typeof event.chunk_index === 'number'
              ? {
                  generationId: String(event.generation_id),
                  assistantMessageId: String(event.assistant_message_id),
                  chunkIndex: event.chunk_index,
                }
              : undefined
            params.onChunk(content, chunkMeta)
          } else if (event.type === 'done') {
            completedProperly = true
            const doneMeta: SendMessageDoneMeta | undefined =
              event.generation_id && event.user_message_id && event.assistant_message_id
                ? {
                    generationId: String(event.generation_id),
                    userMessageId: String(event.user_message_id),
                    assistantMessageId: String(event.assistant_message_id),
                    parentMessageId: typeof event.parent_message_id === 'string' ? event.parent_message_id : undefined,
                    chunkCount: typeof event.chunk_count === 'number' ? event.chunk_count : undefined,
                    finishReason: typeof event.finish_reason === 'string' ? event.finish_reason : undefined,
                  }
                : (startMeta
                    ? { ...startMeta, finishReason: typeof event.finish_reason === 'string' ? event.finish_reason : undefined }
                    : (typeof event.finish_reason === 'string'
                        ? { generationId: '', userMessageId: '', assistantMessageId: '', finishReason: event.finish_reason }
                        : undefined))
            finish(() => params.onDone(typeof event.full_response === 'string' ? event.full_response : accumulated, doneMeta))
            return
          } else if (event.type === 'error') {
            // Terminal, even after chunks: the generation failed mid-stream.
            completedProperly = true
            finish(() => params.onError(String(event.error ?? 'Generation failed'), (event.kind as SseErrorKind) ?? undefined, accumulated))
            return
          }
        }
      }

      // Stream ended without `done`: the connection dropped mid-response.
      if (!completedProperly) {
        finish(() => params.onError('Connection lost before response completed', 'stream_incomplete', accumulated))
      }
    } catch (error) {
      finish(() => params.onError(error instanceof Error ? error.message : 'Stream error', 'stream_incomplete', accumulated))
    }
  }

  void read()
    .catch(() => finish(() => params.onError('Stream error', 'stream_incomplete')))
    .finally(() => {
      params.signal?.removeEventListener('abort', stop)
      clearTimeout(wait)
      // The stream is over: nothing runs upstream any more once the cancels sent have settled.
      cancelsAnswered()
      void Promise.allSettled([...cancels.values()]).then(() => runningCalls.delete(running))
    })
  await settled
}

/**
 * A call in flight that the server can cancel (a `/messages/send` generation, an image or title call): `stop` ends it
 * as the caller's Stop does; `cancelled` settles once the backend has answered its cancel (or the call ended without
 * needing one).
 */
interface RunningCall { stop: () => void; cancelled: Promise<void> }
const runningCalls = new Set<RunningCall>()

/**
 * The longest a stopped call is kept open for its cancel: a send stopped before its headers or `start` frame, an image
 * or title call until it answers (499 once cancelled). Then it is dropped.
 */
export const CANCEL_WAIT_MS = 30_000
/** How often a stopped image or title call repeats its cancel while it hasn't answered (a cancel that lands before the
 * backend registered the call finds nothing). Also the longest pause between retries of a send's cancel. */
export const CANCEL_REPEAT_MS = 2_000
/** The first pause before a send's cancel is retried; it doubles up to CANCEL_REPEAT_MS. */
export const CANCEL_RETRY_FIRST_MS = 250

/** A fresh id for a cancellable call (`generation_id` of a send, `request_id` of an image or title call). */
function newRunId(): string {
  return crypto.randomUUID()
}

type CancelId = { generation_id: string } | { request_id: string }

/**
 * `POST /api/chat/messages/cancel {generation_id}` or `{request_id}`: ends a call on the server (the model call and its
 * billing). Silent: a cancel that fails is no error of the user's (the call already stopped in the page), and a 401
 * there signs nobody out. Resolves whether the answer is final: 2xx (cancelled, or nothing left to cancel), 404 (another
 * user's id), 401 (signed out) and any other refusal are; a network failure, 408, 429 and 5xx (a Worker 502 included)
 * are worth another try.
 */
async function cancelRun(id: CancelId): Promise<boolean> {
  try {
    const response = await auth.optionalAuthFetch(MESSAGE_CANCEL, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(id),
      keepalive: true,
    })
    return !(response.status >= 500 || response.status === 408 || response.status === 429)
  } catch {
    return false
  }
}

/**
 * A send's cancel, retried until the backend answers it (cancelRun), with backoff from CANCEL_RETRY_FIRST_MS up to
 * CANCEL_REPEAT_MS, until `deadline` or a sign-out. Behind Cloud Run the cancel is the only thing that stops a reply:
 * a single failed one would let it run, and bill, to the end.
 */
async function cancelUntilAnswered(id: CancelId, deadline: number): Promise<void> {
  let pause = CANCEL_RETRY_FIRST_MS
  while (!(await cancelRun(id))) {
    if (Date.now() + pause > deadline) return
    await new Promise((resolve) => setTimeout(resolve, pause))
    // Signed out meanwhile: there is no session to cancel with any more.
    if (!auth.getUser()) return
    pause = Math.min(pause * 2, CANCEL_REPEAT_MS)
  }
}

/**
 * Stop every cancellable call in flight and wait (at most `timeoutMs`) for the backend to answer their cancels:
 * sign-out calls this before it ends the session, which the cancels still need. Never throws: one call's stop that
 * throws (a page callback) stops neither the others nor the sign-out.
 */
export async function cancelRunningCalls(timeoutMs = 3000): Promise<void> {
  relayHalted = true
  const calls = [...runningCalls]
  if (calls.length === 0) return
  for (const call of calls) {
    try {
      call.stop()
    } catch (err) {
      console.warn('Stopping a running call failed:', err)
    }
  }
  await Promise.race([
    Promise.allSettled(calls.map((call) => call.cancelled)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ])
}

/**
 * Register an E2E relay call (lib/e2e/transport.ts) that the server can stop by its `X-Chat-Request-Id`: sign-out stops
 * it like the other calls and waits for its cancel. `sendCancel` sends one `POST /messages/cancel {request_id}` (the
 * caller repeats it while the call runs, since one that lands before the backend registered the call finds nothing);
 * `registered` says the relay answered (its headers came, so it has registered the call); sign-out's wait ends at the
 * first cancel answered after that, or when the call ends. `finished` drops the call once its cancels have settled.
 */
export function trackRelayCall(requestId: string, stop: () => void): { sendCancel: () => void; registered: () => void; finished: () => void } {
  const cancels: Promise<boolean>[] = []
  let headersIn = false
  let cancelled!: () => void
  const cancelDone = new Promise<void>((resolve) => { cancelled = resolve })
  const running: RunningCall = { stop, cancelled: cancelDone }
  runningCalls.add(running)
  return {
    sendCancel: () => {
      // Repeated while signed in only: after a sign-out there is no session to cancel with.
      if (cancels.length > 0 && !auth.getUser()) return
      const registeredBefore = headersIn
      const sent = cancelRun({ request_id: requestId })
      if (registeredBefore) void sent.then((answered) => { if (answered) cancelled() })
      cancels.push(sent)
    },
    registered: () => {
      headersIn = true
    },
    finished: () => {
      void Promise.allSettled(cancels).then(() => {
        cancelled()
        runningCalls.delete(running)
      })
    },
  }
}

/**
 * Sign-out in progress: no new E2E relay call may start (lib/e2e/transport.ts checks this before it picks an instance
 * and again before it sends), so nothing begins after cancelRunningCalls took its snapshot. Cleared with the session.
 */
let relayHalted = false

export function relayCallsHalted(): boolean {
  return relayHalted
}

export function resumeRelayCalls(): void {
  relayHalted = false
}

auth.onAuthCleared(resumeRelayCalls)

function stoppedError(): DOMException {
  return new DOMException('The call was stopped.', 'AbortError')
}

/**
 * POST a JSON body with a fresh `request_id` that `/messages/cancel` can stop on the server. The caller's `signal`
 * stops the call at once in the page (the promise rejects with an AbortError); the cancel goes out then and again every
 * CANCEL_REPEAT_MS until the call answers or CANCEL_WAIT_MS passes, since one sent before the backend registered the
 * call finds nothing. The call answers 499 once cancelled (also from another tab): an AbortError too.
 */
async function postCancellable(url: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  const requestId = newRunId()
  const body = JSON.stringify({ ...payload, request_id: requestId })
  if (modelRequestTooLarge(body)) throw new ApiError(REQUEST_TOO_LARGE_MESSAGE, 413)
  if (signal?.aborted) throw stoppedError()
  const transport = new AbortController()
  let answered = false
  let stopped = false
  let repeat: ReturnType<typeof setTimeout> | undefined
  let giveUp: ReturnType<typeof setTimeout> | undefined
  const cancels: Promise<unknown>[] = []
  let rejectStopped!: (error: unknown) => void
  const stoppedHere = new Promise<never>((_, reject) => { rejectStopped = reject })
  stoppedHere.catch(() => {})
  let cancelled!: () => void
  const cancelDone = new Promise<void>((resolve) => { cancelled = resolve })

  const sendCancel = () => {
    // Repeated while signed in only: after a sign-out there is no session to cancel with.
    if (answered || (cancels.length > 0 && !auth.getUser())) return
    const sent = cancelRun({ request_id: requestId })
    // Sign-out waits for the first one's answer.
    if (cancels.length === 0) void sent.then(() => cancelled())
    cancels.push(sent)
    repeat = setTimeout(sendCancel, CANCEL_REPEAT_MS)
  }
  const stop = () => {
    if (stopped || answered) return
    stopped = true
    rejectStopped(stoppedError())
    sendCancel()
    giveUp = setTimeout(() => transport.abort(), CANCEL_WAIT_MS)
  }
  const running: RunningCall = { stop, cancelled: cancelDone }
  runningCalls.add(running)
  signal?.addEventListener('abort', stop, { once: true })

  const request = auth.authFetch(url, { method: 'POST', headers: JSON_HEADERS, body, signal: transport.signal })
  void request
    .catch(() => {})
    .finally(() => {
      answered = true
      clearTimeout(repeat)
      clearTimeout(giveUp)
      signal?.removeEventListener('abort', stop)
      void Promise.allSettled(cancels).then(() => {
        cancelled()
        runningCalls.delete(running)
      })
    })
  const response = await Promise.race([request, stoppedHere])
  if (response.status === 499) throw stoppedError()
  return response
}

export interface SummarizeChatNowResponse {
  generated_summary: GeneratedSummary
  /** Messages this call newly folded into the summary. */
  summarized_count: number
  /** Messages the summarizer had to leave out (they stay in context verbatim). */
  unsummarized_count: number
  summary_model: string
}

/**
 * `POST /messages/summarize`: fold everything before the latest user turn
 * into the chat summary. The plaintext summary comes back once; the caller
 * encrypts it and PATCHes `/chats/{id}/cached-summary`.
 */
export async function summarizeChatNow(params: {
  chatId: string
  messageHistory: Array<{ id?: string; role: 'user' | 'assistant' | 'system'; content: string }>
  cachedSummary?: CachedSummary
}): Promise<SummarizeChatNowResponse> {
  if (e2eInferenceOn()) {
    const { summarizeChatNowE2E } = await import('./e2e/send')
    return summarizeChatNowE2E(params)
  }
  // /messages/summarize reads the chat's stored messages and settings.
  refuseIncognito(params.chatId)
  const body = JSON.stringify({
    chat_id: params.chatId,
    message_history: params.messageHistory,
    cached_summary: params.cachedSummary,
  })
  if (modelRequestTooLarge(body)) throw new ApiError(REQUEST_TOO_LARGE_MESSAGE, 413)
  const response = await auth.authFetch(`${config.API_URL}/messages/summarize`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body,
  })
  if (!response.ok) throw await toApiError(response, 'Failed to summarize the chat')
  return response.json()
}

/** `GET /messages/chat/{id}/encrypted`: the active path (server self-repairs it). */
export async function getEncryptedMessages(chatId: string): Promise<EncryptedMessagesResult> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/messages/chat/${encodeURIComponent(chatId)}/encrypted`)
  if (!response.ok) throw await toApiError(response, 'Failed to load messages')
  return response.json()
}

/** `GET /messages/chat/{id}/tree/metadata`: structure only, no ciphertext. */
export async function getMessageTreeMetadata(chatId: string): Promise<MessageTreeMetadataResponse> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/messages/chat/${encodeURIComponent(chatId)}/tree/metadata`)
  if (!response.ok) throw await toApiError(response, 'Failed to load the message tree')
  return response.json()
}

/** `GET /messages/chat/{id}/count`: stored messages across every branch. */
export async function getChatMessageCount(chatId: string): Promise<{ chat_id: string; total_messages: number }> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/messages/chat/${encodeURIComponent(chatId)}/count`)
  if (!response.ok) throw await toApiError(response, 'Failed to count messages')
  return response.json()
}

export async function getMessageContent(messageId: string): Promise<MessageContentPayload> {
  const response = await auth.authFetch(`${config.API_URL}/messages/${encodeURIComponent(messageId)}/content`)
  if (!response.ok) throw await toApiError(response, 'Failed to load the message')
  return response.json()
}

export async function getMessageContentBatch(ids: string[]): Promise<{ messages: MessageContentPayload[] }> {
  const response = await auth.authFetch(`${config.API_URL}/messages/content/batch`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ ids }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to load messages')
  return response.json()
}

export async function getMessageSiblingsBatch(messageIds: string[]): Promise<{ results: Record<string, SiblingsBatchEntry> }> {
  const response = await auth.authFetch(`${config.API_URL}/messages/siblings/batch`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ message_ids: messageIds }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to load branches')
  return response.json()
}

export async function getMessageRerolls(messageId: string): Promise<RerollsResult> {
  const response = await auth.authFetch(`${config.API_URL}/messages/${encodeURIComponent(messageId)}/rerolls`)
  if (!response.ok) throw await toApiError(response, 'Failed to load branches')
  return response.json()
}

/** `POST /messages/{id}/activate-reroll`: switch branch to this message. */
export async function activateReroll(messageId: string): Promise<ActivateRerollResult> {
  const response = await auth.authFetch(`${config.API_URL}/messages/${encodeURIComponent(messageId)}/activate-reroll`, {
    method: 'POST',
    headers: JSON_HEADERS,
  })
  if (!response.ok) throw await toApiError(response, 'Failed to switch branch')
  return response.json()
}

/** `PUT /messages/{id}`: replace the ciphertext (edit / continue). */
export async function updateMessage(
  messageId: string,
  data: { encrypted_content: string; iv: string; salt: string; enc_version: number; assert_leaf?: boolean },
): Promise<UpdateMessageResult> {
  const response = await auth.authFetch(`${config.API_URL}/messages/${encodeURIComponent(messageId)}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(data),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to update the message')
  return response.json()
}

export async function deleteMessage(messageId: string, options?: { cascade?: boolean }): Promise<DeleteMessageResult> {
  const query = options?.cascade ? '?cascade=true' : ''
  const response = await auth.authFetch(`${config.API_URL}/messages/${encodeURIComponent(messageId)}${query}`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toApiError(response, 'Failed to delete the message')
  return response.json()
}

export async function deleteSiblings(messageId: string, direction: 'left' | 'right' | 'all'): Promise<DeleteSiblingsResult> {
  const response = await auth.authFetch(
    `${config.API_URL}/messages/${encodeURIComponent(messageId)}/siblings?direction=${encodeURIComponent(direction)}`,
    { method: 'DELETE' },
  )
  if (!response.ok) throw await toApiError(response, 'Failed to delete branches')
  return response.json()
}

/**
 * Multi-select delete: each message goes as a single (non-cascade) delete
 * would take it, deepest first, in one server transaction.
 */
export async function deleteMessagesBatch(chatId: string, messageIds: string[]): Promise<DeleteMessagesBatchResult> {
  refuseIncognito(chatId)
  const response = await auth.authFetch(`${config.API_URL}/messages/batch/delete`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ chat_id: chatId, message_ids: messageIds }),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to delete messages')
  const result = await response.json()
  return {
    message: result.message ?? '',
    deleted_message_ids: result.deleted_message_ids ?? [],
    missing_message_ids: result.missing_message_ids ?? [],
    new_active_message_id: result.new_active_message_id ?? null,
  }
}

/** `POST /messages/batch/last-messages`: ciphertext previews for the chat list. */
export async function batchGetLastMessages(chatIds: string[]): Promise<{ messages: Record<string, BatchLastMessage | null> }> {
  if (chatIds.length === 0) return { messages: {} }
  const response = await auth.authFetch(`${config.API_URL}/messages/batch/last-messages`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ chat_ids: chatIds }),
  })
  if (!response.ok) return { messages: {} }
  return response.json()
}

// ---------------------------------------------------------------------------
// Encrypted files. The browser encrypts (lib/file-crypto.ts); these
// calls only move ciphertext and opaque ids.
// ---------------------------------------------------------------------------

export type FilePurpose = 'attachment' | 'generated' | 'thumbnail'

export interface FileTransfer {
  method?: string
  url: string
  headers?: Record<string, string>
  /**
   * true: a same-origin path on this API that needs the session's credentials;
   * false: a presigned storage URL that must be called without it.
   */
  auth?: boolean
  /** Seconds a presigned URL stays valid. */
  expires_in?: number | null
}

export interface CreateFileResult {
  file_id: string
  upload: FileTransfer
}

/** `GET /files/{id}` and the `GET /files` items. Everything sensitive is ciphertext. */
export interface FileRecord {
  file_id: string
  purpose?: FilePurpose | string
  /** Ciphertext size in bytes. */
  size?: number
  created_at?: string | null
  chat_id?: string | null
  message_id?: string | null
  thumbnail_of?: string | null
  /** The thumbnail's file id, when the server reports it. */
  thumbnail_id?: string | null
  /** The newest completed thumbnail, with its own key and download target. */
  thumbnail?: FileRecord | null
  completed_at?: string | null
  wrapped_key?: string | null
  wrapped_key_iv?: string | null
  metadata_encrypted?: string | null
  metadata_iv?: string | null
  enc_version?: number | null
  download?: FileTransfer | null
}

export interface FileListPage {
  files: FileRecord[]
  next_cursor: string | null
}

/** The file (or its message) was deleted: render "file deleted". */
export class FileNotFoundError extends ApiError {
  constructor(public readonly fileId: string) {
    super('This file was deleted.', 404)
    this.name = 'FileNotFoundError'
  }
}

function normalizeFileRecord(raw: Record<string, unknown>): FileRecord {
  const id = (raw.file_id ?? raw.id) as string
  const thumbnail = raw.thumbnail && typeof raw.thumbnail === 'object' ? raw.thumbnail as Record<string, unknown> : null
  const thumbnailId = (raw.thumbnail_id ?? raw.thumbnail_file_id ?? thumbnail?.file_id ?? thumbnail?.id ?? null) as string | null
  return {
    ...(raw as unknown as FileRecord),
    file_id: id,
    thumbnail_id: thumbnailId,
    thumbnail: thumbnail && thumbnailId
      ? { ...(thumbnail as unknown as FileRecord), file_id: thumbnailId, purpose: 'thumbnail', thumbnail_of: id, thumbnail: null }
      : null,
  }
}

const FILE_BLOB_PATH = /\/files\/([^/?#]+)\/blob(?:[?#].*)?$/

/**
 * Where a file transfer goes. Backend URLs (`/files/{id}/blob`, local and
 * dev storage) go through the same-origin API with the session's auth; any
 * other URL is a presigned storage URL and is fetched without credentials
 * (the session's credentials must never reach a third-party origin).
 */
export function resolveFileTransferUrl(url: string, auth?: boolean): { viaApi: boolean; url: string } {
  const apiBase = config.API_URL.replace(/\/+$/, '')
  // The server says which it is: a presigned URL never gets the session's credentials.
  if (auth === false) return { viaApi: false, url }
  if (url.startsWith(apiBase + '/')) return { viaApi: true, url }
  let parsed: URL | null = null
  try {
    parsed = new URL(url, typeof window !== 'undefined' ? window.location.href : 'http://localhost')
  } catch {
    parsed = null
  }
  const sameOrigin = typeof window !== 'undefined' && parsed?.origin === window.location.origin
  const isRelative = url.startsWith('/') && !url.startsWith('//')
  const blobMatch = parsed ? FILE_BLOB_PATH.exec(parsed.pathname) : null
  if (blobMatch && (isRelative || sameOrigin || parsed?.pathname.includes(`${apiBase}/files/`))) {
    return { viaApi: true, url: `${apiBase}/files/${blobMatch[1]}/blob${parsed?.search ?? ''}` }
  }
  if (isRelative || sameOrigin || auth === true) return { viaApi: true, url }
  return { viaApi: false, url }
}

function transferFetch(transfer: FileTransfer, init: RequestInit): Promise<Response> {
  const target = resolveFileTransferUrl(transfer.url, transfer.auth)
  const headers = new Headers(init.headers as HeadersInit | undefined)
  for (const [key, value] of Object.entries(transfer.headers ?? {})) headers.set(key, value)
  if (target.viaApi) return auth.authFetch(target.url, { ...init, headers })
  // Presigned storage URL: no Authorization, no cookies, no referrer.
  return fetch(target.url, { ...init, headers, credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors' })
}

/** `POST /files`: reserve a file and get its upload target. */
export async function createFile(params: { size: number; purpose: FilePurpose; thumbnail_of?: string }): Promise<CreateFileResult> {
  const response = await auth.authFetch(`${config.API_URL}/files`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(params),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to start the upload')
  const data = await response.json()
  return { file_id: (data.file_id ?? data.id) as string, upload: data.upload as FileTransfer }
}

/** PUT the ciphertext to the upload target (backend blob route or presigned URL). */
export async function uploadFileBlob(upload: FileTransfer, ciphertext: Uint8Array | Blob, signal?: AbortSignal): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
  const response = await transferFetch(upload, {
    method: upload.method || 'PUT',
    headers,
    body: ciphertext as BodyInit,
    signal,
  })
  if (!response.ok) throw await toApiError(response, 'Failed to upload the file')
}

/** `POST /files/{id}/complete` with the wrapped key and the encrypted metadata. */
export async function completeFile(fileId: string, data: {
  wrapped_key: string
  wrapped_key_iv: string
  metadata_encrypted: string
  metadata_iv: string
  enc_version: WriteEncVersion
}): Promise<FileRecord> {
  const response = await auth.authFetch(`${config.API_URL}/files/${encodeURIComponent(fileId)}/complete`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(data),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to finish the upload')
  const body = await response.json().catch(() => ({}))
  return normalizeFileRecord({ file_id: fileId, ...body })
}

/** `GET /files/{id}`: metadata ciphertext, wrapped key and the download target. */
export async function getFile(fileId: string): Promise<FileRecord> {
  refuseIncognito(fileId)
  const response = await auth.authFetch(`${config.API_URL}/files/${encodeURIComponent(fileId)}`)
  if (response.status === 404) throw new FileNotFoundError(fileId)
  if (!response.ok) throw await toApiError(response, 'Failed to load the file')
  return normalizeFileRecord(await response.json())
}

/** Download a file's ciphertext. */
export async function downloadFileBytes(record: FileRecord, signal?: AbortSignal): Promise<Uint8Array> {
  const download = record.download ?? { url: `${config.API_URL}/files/${encodeURIComponent(record.file_id)}/blob` }
  const response = await transferFetch(download, { method: 'GET', signal })
  if (response.status === 404) throw new FileNotFoundError(record.file_id)
  if (!response.ok) throw await toApiError(response, 'Failed to download the file')
  return new Uint8Array(await response.arrayBuffer())
}

/** `GET /files?purpose&cursor&limit`: the library list, newest first. */
export async function listFiles(params: { purpose?: FilePurpose; cursor?: string | null; limit?: number } = {}): Promise<FileListPage> {
  const query = new URLSearchParams()
  if (params.purpose) query.set('purpose', params.purpose)
  if (params.cursor) query.set('cursor', params.cursor)
  if (params.limit != null) query.set('limit', String(params.limit))
  const suffix = query.toString() ? `?${query}` : ''
  const response = await auth.authFetch(`${config.API_URL}/files${suffix}`)
  if (!response.ok) throw await toApiError(response, 'Failed to load your files')
  const data = await response.json()
  const items: unknown[] = Array.isArray(data) ? data : (data.files ?? data.items ?? [])
  return {
    files: items.map((item) => normalizeFileRecord(item as Record<string, unknown>)),
    next_cursor: Array.isArray(data) ? null : ((data.next_cursor ?? data.cursor ?? null) as string | null),
  }
}

/** `DELETE /files/{id}` (its thumbnail goes with it). A missing file counts as deleted. */
export async function deleteFile(fileId: string): Promise<void> {
  // An incognito chat's file was never uploaded: dropping it from memory deletes it.
  if (isIncognitoFileId(fileId)) {
    dropIncognitoFile(fileId)
    return
  }
  const response = await auth.authFetch(`${config.API_URL}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw await toApiError(response, 'Failed to delete the file')
}

// ---------------------------------------------------------------------------
// Image generation and titles
// ---------------------------------------------------------------------------

export interface ImageModel {
  /** Unique per kind only: one chute can be listed as both a generate and an edit model. */
  id: string
  name?: string
  slug?: string
  kind: 'generate' | 'edit'
  pricing?: { usd_per_hour?: number; usd_per_second?: number } | null
  default_size?: { width: number; height: number } | null
  /** The smallest and largest side in pixels (the API sends one number for both sides). */
  min_size?: number | null
  max_size?: number | null
  hot?: boolean
  /** Edit models: how many input images they take. */
  max_input_images?: number
  prompt_max_length?: number
  /** Whether it runs in a TEE; null while the server can't tell. */
  tee?: boolean | null
  /** A media model (`/models/media`): it runs outside a TEE and its prompts are not end-to-end encrypted. */
  media?: boolean
  /** Media models: the catalog's price. */
  media_pricing?: MediaPricing | null
}

export interface ImageModelCatalog {
  /** In fallback order. */
  models: ImageModel[]
  /** The default id of each kind (the first hot model). */
  defaults: { generate?: string | null; edit?: string | null }
}

/** `${kind}:${id}`: the image model key (ids are unique per kind only). */
export function imageModelKey(model: Pick<ImageModel, 'id' | 'kind'>): string {
  return `${model.kind}:${model.id}`
}

const IMAGE_MODEL_CACHE_TTL_MS = 5 * 60_000
let imageModelCache: { at: number; promise: Promise<ImageModelCatalog> } | null = null

/** `GET /models/images`: the allowlisted image chutes. Cached 5 minutes; failures aren't. */
export function getImageModels(options: { force?: boolean } = {}): Promise<ImageModelCatalog> {
  if (!options.force && imageModelCache && Date.now() - imageModelCache.at < IMAGE_MODEL_CACHE_TTL_MS) {
    return imageModelCache.promise
  }
  const promise = (async () => {
    const response = await auth.authFetch(`${config.API_URL}/models/images`)
    if (!response.ok) throw await toApiError(response, 'Failed to load the image models')
    const data = await response.json()
    const raw: unknown[] = Array.isArray(data?.models) ? data.models : []
    const models = raw
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string')
      .map((m) => ({ ...(m as unknown as ImageModel), kind: m.kind === 'edit' ? 'edit' : 'generate' }) as ImageModel)
    const defaults = data?.defaults && typeof data.defaults === 'object' ? data.defaults : {}
    return {
      models,
      defaults: {
        generate: typeof defaults.generate === 'string' ? defaults.generate : null,
        edit: typeof defaults.edit === 'string' ? defaults.edit : null,
      },
    }
  })()
  imageModelCache = { at: Date.now(), promise }
  promise.catch(() => {
    if (imageModelCache?.promise === promise) imageModelCache = null
  })
  return promise
}

export function clearImageModelCache(): void {
  imageModelCache = null
}

// ---------------------------------------------------------------------------
// Media models (video, and images outside a TEE), as the server lists them:
// an empty list hides Video mode and adds nothing to Image mode.
// ---------------------------------------------------------------------------

export const MEDIA_PRICE_UNITS = ['second', 'image', 'request']

export interface MediaPricing {
  /** One of `MEDIA_PRICE_UNITS`; `second` is a second of video. */
  unit: string
  usd: number
  /** Price per unit at each resolution, when it differs. */
  by_resolution?: Record<string, number>
  /** The charge may turn out lower: this price is an upper bound. */
  up_to?: boolean
}

export interface MediaModel {
  id: string
  name?: string
  kind: 'video' | 'image'
  durations?: number[] | null
  default_duration?: number | null
  resolutions?: string[] | null
  default_resolution?: string | null
  aspect_ratios?: string[] | null
  default_aspect_ratio?: string | null
  prompt_max_length?: number | null
  /** Whether the video can have sound, and whether it can start from a picture. */
  sound?: boolean
  first_frame?: boolean
  pricing?: MediaPricing | null
}

export interface MediaModelCatalog {
  models: MediaModel[]
  defaults: { video?: string | null; image?: string | null }
}

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null

function parseMediaModel(raw: Record<string, unknown>): MediaModel | null {
  if (typeof raw.id !== 'string' || (raw.kind !== 'video' && raw.kind !== 'image')) return null
  const pricing = raw.pricing && typeof raw.pricing === 'object' ? raw.pricing as Record<string, unknown> : null
  // A price that can't be shown before the run: the model isn't offered.
  if (pricing && !MEDIA_PRICE_UNITS.includes(String(pricing.unit))) return null
  const byResolution = pricing?.by_resolution && typeof pricing.by_resolution === 'object'
    ? Object.fromEntries(Object.entries(pricing.by_resolution as Record<string, unknown>).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)))
    : undefined
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : undefined,
    kind: raw.kind,
    durations: Array.isArray(raw.durations) ? raw.durations.filter((v): v is number => Number.isInteger(v)) : null,
    default_duration: Number.isInteger(raw.default_duration) ? raw.default_duration as number : null,
    resolutions: strings(raw.resolutions),
    default_resolution: typeof raw.default_resolution === 'string' ? raw.default_resolution : null,
    aspect_ratios: strings(raw.aspect_ratios),
    default_aspect_ratio: typeof raw.default_aspect_ratio === 'string' ? raw.default_aspect_ratio : null,
    prompt_max_length: Number.isInteger(raw.prompt_max_length) ? raw.prompt_max_length as number : null,
    sound: raw.sound === true,
    first_frame: raw.first_frame === true,
    pricing: pricing && typeof pricing.unit === 'string' && typeof pricing.usd === 'number' && Number.isFinite(pricing.usd)
      ? { unit: pricing.unit, usd: pricing.usd, ...(byResolution && Object.keys(byResolution).length ? { by_resolution: byResolution as Record<string, number> } : {}), ...(pricing.up_to === true ? { up_to: true } : {}) }
      : null,
  }
}

let mediaModelCache: { at: number; promise: Promise<MediaModelCatalog> } | null = null
/** The media models of the last catalog read, by id: `generateImage` sends these through the media route. */
const knownMediaModels = new Map<string, MediaModel>()

/** `GET /models/media`. Cached 5 minutes like the image models; failures aren't. */
export function getMediaModels(options: { force?: boolean } = {}): Promise<MediaModelCatalog> {
  if (!options.force && mediaModelCache && Date.now() - mediaModelCache.at < IMAGE_MODEL_CACHE_TTL_MS) {
    return mediaModelCache.promise
  }
  const promise = (async () => {
    const response = await auth.authFetch(`${config.API_URL}/models/media`)
    if (!response.ok) throw await toApiError(response, 'Failed to load the media models')
    const data = await response.json()
    const raw: unknown[] = Array.isArray(data?.models) ? data.models : []
    const models = raw
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map(parseMediaModel)
      .filter((m): m is MediaModel => m !== null)
    const defaults = data?.defaults && typeof data.defaults === 'object' ? data.defaults : {}
    knownMediaModels.clear()
    for (const model of models) knownMediaModels.set(model.id, model)
    return {
      models,
      defaults: {
        video: typeof defaults.video === 'string' ? defaults.video : null,
        image: typeof defaults.image === 'string' ? defaults.image : null,
      },
    }
  })()
  mediaModelCache = { at: Date.now(), promise }
  promise.catch(() => {
    if (mediaModelCache?.promise === promise) mediaModelCache = null
  })
  return promise
}

export function clearMediaModelCache(): void {
  mediaModelCache = null
  knownMediaModels.clear()
}

/** A media image model as an image-mode entry (generate only: these take no input image here). */
export function mediaImageModel(model: MediaModel): ImageModel {
  return {
    id: model.id,
    name: model.name ?? model.id,
    kind: 'generate',
    tee: false,
    media: true,
    media_pricing: model.pricing ?? null,
    ...(model.prompt_max_length ? { prompt_max_length: model.prompt_max_length } : {}),
  }
}

/** The media model `id` from the last catalog read; null when it isn't one. */
export function findMediaModel(id: string): MediaModel | null {
  return knownMediaModels.get(id) ?? null
}

export interface MediaGenerateParams {
  model: string
  prompt: string
  duration?: number
  resolution?: string
  aspect_ratio?: string
  sound?: boolean
  /** A data: URL of the picture the video starts from. */
  first_frame?: string
  /** The request's idempotency key: the same id for a retry of the same request. */
  request_id?: string
}

export type MediaJobStatus = 'pending' | 'submitted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired'

export interface MediaJob {
  id: string
  status: MediaJobStatus | string
  done: boolean
  error: { code: string; message: string } | null
  /** What it cost, in USD: 0 when it was not charged, null until it is settled. */
  charge?: number | null
  artifacts: Array<{ index: number; content_type?: string | null; size_bytes?: number | null; kind?: string | null; available?: boolean; expires_at?: string | null }>
  created_at?: string | null
  started_at?: string | null
  finished_at?: string | null
}

export type MediaGenerateResult =
  | { job: { id: string; status: string; model: string; kind: string } }
  | { image: { b64: string; mime: string; width?: number | null; height?: number | null; model: string } }

/**
 * `POST /media/generate`: a video starts a job (poll `getMediaJob`), an
 * image comes back inline. The request id is the job request's
 * idempotency key.
 */
export async function generateMedia(params: MediaGenerateParams, signal?: AbortSignal): Promise<MediaGenerateResult> {
  const response = await auth.authFetch(`${config.API_URL}/media/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...params, request_id: params.request_id ?? newRunId() }),
    signal,
  })
  if (!response.ok) throw await toApiError(response, 'Generation failed')
  return response.json()
}

/** `GET /media/jobs/{id}`. */
export async function getMediaJob(id: string, signal?: AbortSignal): Promise<MediaJob> {
  const response = await auth.authFetch(`${config.API_URL}/media/jobs/${encodeURIComponent(id)}`, { signal })
  if (!response.ok) throw await toApiError(response, 'Failed to read the job')
  return response.json()
}

/** `POST /media/jobs/{id}/cancel`: true when the request was accepted, false when it was refused (409). An accepted request doesn't end the job. */
export async function cancelMediaJob(id: string): Promise<boolean> {
  const response = await auth.authFetch(`${config.API_URL}/media/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
  if (response.status === 409) return false
  if (!response.ok) throw await toApiError(response, 'Failed to cancel the job')
  return true
}

/** Where the browser itself can download a job's result, straight to disk (the session's cookie authenticates it). */
export function mediaArtifactUrl(id: string, index: number): string {
  return `${config.API_URL}/media/jobs/${encodeURIComponent(id)}/artifacts/${index}`
}

/** A result that is larger than the caller takes; nothing of it was read. */
export class ArtifactTooLargeError extends Error {
  constructor(public readonly size: number) {
    super('The result is larger than asked for.')
    this.name = 'ArtifactTooLargeError'
  }
}

/** `GET /media/jobs/{id}/artifacts/{index}`: the result's bytes and type, or an error for a file that was cut off (`size`: the job's own word). */
export async function fetchMediaArtifact(id: string, index: number, signal?: AbortSignal, maxBytes = Infinity, size?: number | null): Promise<{ bytes: Uint8Array; mime: string }> {
  if (size && size > maxBytes) throw new ArtifactTooLargeError(size)
  const response = await auth.authFetch(mediaArtifactUrl(id, index), { signal })
  if (!response.ok) throw await toApiError(response, 'Failed to download the result')
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    void response.body?.cancel().catch(() => {})
    throw new ArtifactTooLargeError(Number(response.headers.get('content-length')))
  }
  const mime = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase()
  const bytes = new Uint8Array(await response.arrayBuffer())
  // The edge states the length, and a file that was cut off fails before this; an encoded answer has no usable length.
  const stated = response.headers.get('content-length')
  const cutOff = stated && !response.headers.get('content-encoding') && bytes.length !== Number(stated)
  if (cutOff || (size && bytes.length !== size)) throw new Error('The download was cut off.')
  return { bytes, mime }
}

/** `GET /files/usage`: how much of the account's file storage is taken, in bytes. */
export async function getFileUsage(): Promise<{ used: number; limit: number }> {
  const response = await auth.authFetch(`${config.API_URL}/files/usage`)
  if (!response.ok) throw await toApiError(response, 'Failed to read the file storage')
  return response.json()
}

export interface GeneratedImageResult {
  b64: string
  mime: string
  model: string
  width?: number
  height?: number
  /** End-to-end encrypted image mode: what served the image (stored inside the reply's ciphertext). */
  e2e?: E2ERecord
}

/**
 * `POST /images/generate` (not streamed, billed to the user, 120 s server
 * timeout). With `input_images` and an edit model it edits. The server
 * keeps nothing; the caller encrypts and uploads the result. `signal` stops
 * it on the server too (postCancellable); a stopped call rejects with an
 * AbortError.
 */
export async function generateImage(params: {
  model: string
  prompt: string
  input_images?: string[]
  size?: string
  signal?: AbortSignal
}): Promise<GeneratedImageResult> {
  // A media model never runs end-to-end encrypted: it goes through the chat API's media route.
  const media = findMediaModel(params.model)
  if (media?.kind === 'image') {
    const result = await generateMedia({ model: media.id, prompt: params.prompt }, params.signal)
    if (!('image' in result)) throw new ApiError('The image model returned no image. Try again.', 502)
    const { b64, mime, model, width, height } = result.image
    return { b64, mime, model, ...(width ? { width } : {}), ...(height ? { height } : {}) }
  }
  if (e2eInferenceOn()) {
    const { generateImageModeE2E } = await import('./e2e/send')
    return generateImageModeE2E(params)
  }
  const response = await postCancellable(`${config.API_URL}/images/generate`, {
    model: params.model,
    prompt: params.prompt,
    ...(params.input_images && params.input_images.length > 0 ? { input_images: params.input_images } : {}),
    ...(params.size ? { size: params.size } : {}),
  }, params.signal)
  if (!response.ok) {
    const error = await toApiError(response, 'Image generation failed')
    throw error
  }
  return response.json()
}

/**
 * `POST /titles/generate`: a title for the first exchange (stateless, billed, nothing stored). Cancellable like an
 * image call: by `signal`, and by sign-out.
 */
export async function generateTitle(text: string, signal?: AbortSignal): Promise<string> {
  if (e2eInferenceOn()) {
    const { generateTitleE2E } = await import('./e2e/send')
    return generateTitleE2E(text, signal)
  }
  const response = await postCancellable(`${config.API_URL}/titles/generate`, { text }, signal)
  if (!response.ok) throw await toApiError(response, 'Failed to generate a title')
  const data = await response.json()
  return typeof data?.title === 'string' ? data.title : ''
}

// ---------------------------------------------------------------------------
// Encrypted share links. The browser encrypts the snapshot under a
// share key that only the link's fragment carries; these calls move ciphertext
// and ids only. The public calls go without credentials: viewing needs no
// account.
// ---------------------------------------------------------------------------

export type ShareScope = 'path' | 'tree'

/** The owner's view of a live share link. */
export interface ShareItem {
  id: string
  chat_id: string
  scope: ShareScope
  created_at: string
  expires_at: string | null
  file_count: number
  /** Snapshot ciphertext bytes. */
  size: number
  /** The share key encrypted under the owner's DEK (v3), bound to the share id (to copy the link again). */
  owner_key_encrypted: string | null
  owner_key_iv: string | null
  chat_title_encrypted: string | null
  chat_title_iv: string | null
  chat_title_enc_version: number | null
}

export interface CreateShareParams {
  /**
   * Client-chosen share id: 16 CSPRNG bytes as 22 base64url
   * characters, so the owner's key copy can name it before the request.
   * A taken id is a 409.
   */
  id?: string
  chat_id: string
  scope: ShareScope
  snapshot_encrypted: string
  snapshot_iv: string
  enc_version: 1
  file_ids: string[]
  expires_at?: string | null
  owner_key_encrypted?: string
  owner_key_iv?: string
}

/** `POST /shares`: store an encrypted snapshot and its file allow-list. */
export async function createShare(params: CreateShareParams): Promise<ShareItem> {
  refuseIncognito(params.chat_id, ...params.file_ids)
  const response = await auth.authFetch(`${config.API_URL}/shares`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(params),
  })
  if (!response.ok) throw await toApiError(response, 'Failed to create the share link')
  return response.json()
}

/** `GET /shares?chat_id`: the caller's live links, newest first. */
export async function listShares(chatId?: string): Promise<ShareItem[]> {
  refuseIncognito(chatId)
  const suffix = chatId ? `?chat_id=${encodeURIComponent(chatId)}` : ''
  const response = await auth.authFetch(`${config.API_URL}/shares${suffix}`)
  if (!response.ok) throw await toApiError(response, 'Failed to load your share links')
  const data = await response.json()
  return (data.shares ?? []) as ShareItem[]
}

/** `DELETE /shares/{id}`: revoke a link (its snapshot is deleted). A missing link counts as revoked. */
export async function revokeShare(shareId: string): Promise<void> {
  const response = await auth.authFetch(`${config.API_URL}/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw await toApiError(response, 'Failed to revoke the link')
}

/** A share that doesn't exist, was revoked or expired (the server doesn't say which). */
export class ShareUnavailableError extends ApiError {
  constructor() {
    super('This shared chat is no longer available.', 404)
    this.name = 'ShareUnavailableError'
  }
}

/** `GET /public/shares/{id}` (metadata) plus the raw ciphertext from `/snapshot`. */
export interface PublicShare {
  id: string
  /** The snapshot ciphertext (raw bytes from GET /public/shares/{id}/snapshot). */
  snapshot_ciphertext: Uint8Array
  snapshot_iv: string
  snapshot_size?: number
  snapshot_etag?: string
  enc_version: number
  created_at: string
  expires_at: string | null
  files: Array<{ file_id: string; size: number }>
}

const PUBLIC_INIT: RequestInit = { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }

/**
 * A shared chat, no account needed: `GET /public/shares/{id}` (metadata)
 * then `GET /public/shares/{id}/snapshot` (the ciphertext as raw bytes).
 */
export async function getPublicShare(shareId: string, signal?: AbortSignal): Promise<PublicShare> {
  const base = `${config.API_URL}/public/shares/${encodeURIComponent(shareId)}`
  const response = await publicFetch(base, { ...PUBLIC_INIT, signal })
  if (response.status === 404) throw new ShareUnavailableError()
  if (!response.ok) throw await toApiError(response, 'Failed to load the shared chat')
  const meta = await response.json() as Omit<PublicShare, 'snapshot_ciphertext'>
  const snapshot = await publicFetch(`${base}/snapshot`, { ...PUBLIC_INIT, signal })
  if (snapshot.status === 404) throw new ShareUnavailableError()
  if (!snapshot.ok) throw await toApiError(snapshot, 'Failed to load the shared chat')
  return { ...meta, snapshot_ciphertext: new Uint8Array(await snapshot.arrayBuffer()) }
}

/** A shared file's ciphertext (the server redirects to storage when it's S3). */
export async function downloadPublicShareFile(shareId: string, fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
  const url = `${config.API_URL}/public/shares/${encodeURIComponent(shareId)}/files/${encodeURIComponent(fileId)}`
  const response = await publicFetch(url, { ...PUBLIC_INIT, signal })
  if (response.status === 404) throw new FileNotFoundError(fileId)
  if (!response.ok) throw await toApiError(response, 'Failed to download the shared file')
  return new Uint8Array(await response.arrayBuffer())
}
