/**
 * The chat API's addresses, in one place. The browser calls the backend on its own origin: chat's routes under
 * `/api/chat`, and the site's sign-in routes `/api/auth/oauth/start` and `/api/auth/logout`. The chat Worker passes
 * `/api/*` to the backend (chat/worker/index.ts).
 */

/** Chat's own routes. */
export const API_BASE = '/api/chat'

/**
 * `GET`: the session read, `{signed_in, csrf_token, user: {id, chutes_user_id, chutes_username}, has_encryption_pin,
 * chutes_connected}` (the account id is the Chutes user id; the backend creates the chat account at sign-in).
 */
export const CHAT_SESSION = `${API_BASE}/session`

/** PIN routes. */
export const PIN_SET = `${API_BASE}/encryption-pin/set`
export const PIN_RESET = `${API_BASE}/encryption-pin/reset`
export const PIN_VERIFY_DATA = `${API_BASE}/encryption-pin/verify-data`

/**
 * `POST {confirm: true}` (a chat write that spends this session's `account_delete` step-up): deletes the chat account
 * with everything the chat stores for it, and ends its sessions. The Chutes account stays.
 */
export const ACCOUNT_DELETE = `${API_BASE}/account/delete`
/** Where the browser goes once the chat account is deleted. */
export const ACCOUNT_DELETED_PAGE = '/account-deleted/'

/** Test mode (development and test backends with CHAT_ENABLE_TEST_LOGIN=true only; 404 elsewhere). */
export const TEST_LOGIN = `${API_BASE}/test/login`
export const TEST_STEP_UP = `${API_BASE}/test/step-up`

/** The site's Sign in with Chutes start (a top-level navigation; the backend keeps the OAuth state in a sealed cookie). */
export const OAUTH_START = '/api/auth/oauth/start'
/**
 * `POST {generation_id}` or `POST {request_id}` (a normal chat write): ends a `/messages/send` generation, or an
 * `/images/generate` or `/titles/generate` call, on the server. Stop and sign-out send it with the id the browser gave
 * the call (lib/api.ts).
 */
export const MESSAGE_CANCEL = `${API_BASE}/messages/cancel`

/** The site's sign-out (`POST`, 204): ends this browser's session. */
export const SITE_LOGOUT = '/api/auth/logout'

/** The page the IdP round trip comes back to (`?step_up=<purpose>`, `?error=<code>`). */
export const CALLBACK_PAGE = '/auth/callback/'

/** The step-up purposes the server knows. */
export type ServerStepUpPurpose = 'pin_reset' | 'dek_rotate' | 'dek_drop'

/** Where "Sign in with Chutes" goes: the start route, back to the callback page. */
export function signInStartUrl(): string {
  return `${OAUTH_START}?${new URLSearchParams({ next: CALLBACK_PAGE })}`
}

/** The same sign-in straight at the Chutes sign-in service, whose page takes a hotkey (chutes.ai's doesn't). */
export function hotkeySignInUrl(): string {
  return `${signInStartUrl()}&intent=hotkey`
}

/**
 * `POST {purpose}` (a normal chat write: Origin, session, CSRF token): starts a step-up and answers `{authorize_url}`,
 * the IdP round trip the browser then goes to; the backend returns to `/auth/callback/?step_up=<purpose>`.
 */
export const STEP_UP_START = `${API_BASE}/step-up/start`

/**
 * The largest model request body the API takes (`/messages/send`, `/messages/summarize`, `/images/generate`): 30 MiB,
 * because Cloud Run refuses HTTP/1 bodies over 32 MiB.
 */
export const MAX_MODEL_REQUEST_BYTES = 30 * 1024 * 1024

/**
 * The backend's E2E relay: ciphertext, public evidence and Intel's and NVIDIA's
 * signed answers only. Off for this user unless the session says `e2e_inference`.
 */
export const E2E_BASE = `${API_BASE}/e2e`
/** `GET`: the chute's listed E2E instances (keys, single-use nonces). */
export const e2eInstancesPath = (chuteId: string) => `${E2E_BASE}/instances/${encodeURIComponent(chuteId)}`
/** `POST`: one sealed E2E v1 call, relayed byte for byte. */
export const E2E_INVOKE = `${E2E_BASE}/invoke`

/**
 * The web search relay: the search VM endpoint (SearXNG in Intel TDX VMs), reached through our backend, which adds the
 * endpoint's key and sees only the listing, the VM's public evidence and ciphertext. 404 unless the session says `web_search_enabled`.
 */
export const SEARCH_BASE = `${API_BASE}/search`
/** `GET`: the endpoint's listing (instances, their ML-KEM keys and single-use nonces, the signed measurement documents). */
export const SEARCH_INSTANCES = `${SEARCH_BASE}/instances`
/** `GET ?instance_id=&nonce=<64 hex>`: the VM's `/attest` answer for the browser's nonce. */
export const SEARCH_EVIDENCE = `${SEARCH_BASE}/evidence`
/** `POST`: one sealed E2E v2 search (`X-Instance-Id`, `X-E2E-Nonce`, `X-E2E-Path: /v1/search`). */
export const SEARCH_E2E = `${SEARCH_BASE}/e2e`
