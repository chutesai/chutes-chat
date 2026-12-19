/**
 * What an unsealed answer of the search relay (`POST /api/chat/search/e2e`) means: the search VM's gate chooses among
 * 15 fixed refusals (chutes-vm-endpoint-gate's wire specification), the vms validator adds its own `endpoint_*` and `vm_*` codes,
 * and our relay its common ones. None of these is authenticated (the relay could write any of them), so each maps to
 * a fixed sentence and a kind the chat already shows; no text from any of them reaches the user or the model.
 */

/** The gate's 15 refusals and their statuses (chutes-vm-sdk's `VM_REFUSALS`). */
export const GATE_REFUSALS: Readonly<Record<string, number>> = Object.freeze({
  e2e_v2_undecryptable: 400,
  e2e_v2_malformed: 400,
  e2e_v2_identity_unknown: 503,
  e2e_v2_wrong_endpoint: 403,
  e2e_v2_wrong_instance: 403,
  e2e_v2_method: 405,
  e2e_v2_wrong_path: 403,
  e2e_v2_route_not_served: 404,
  e2e_v2_stream_mismatch: 400,
  e2e_v2_stale: 400,
  e2e_v2_from_the_future: 400,
  e2e_v2_replayed: 409,
  e2e_v2_busy: 503,
  e2e_v2_app_failed: 502,
  e2e_v2_answer_too_large: 502,
})

/** The validator's codes the relay passes (with their status as the validator answers it). */
export const VALIDATOR_CODES = new Set([
  'endpoint_nonce_invalid',
  'endpoint_instance_not_ready',
  'endpoint_instance_not_found',
  'endpoint_no_instance',
  'endpoint_busy',
  'endpoint_rate_limited',
  'endpoint_monthly_limit',
  'endpoint_caller_monthly_limit',
  'endpoint_nonce_limit',
  'endpoint_limiter_unavailable',
  'vm_attest_invalid',
  'vm_attest_unavailable',
  'vm_key_changed',
  'endpoint_upstream_error',
  'endpoint_upstream_failed',
  'endpoint_upstream_timeout',
  'endpoint_response_too_large',
])

/** Our relay's own codes on the search routes: `rate_limited` is this user's limit, `search_busy` the service's. */
export const RELAY_CODES = new Set(['rate_limited', 'search_busy', 'invalid_request', 'upstream_unreachable', 'upstream_error', 'search_unavailable'])

/** After these the same blob is sent once more to the same instance with a fresh nonce (the SDK's `RESENT_AFTER`). */
export const RESEND_AFTER: ReadonlyArray<readonly [number, string]> = [
  [403, 'endpoint_nonce_invalid'],
  [409, 'endpoint_instance_not_ready'],
]

export interface Refusal {
  status: number
  /** A code this client knows, or null (an unknown code, or a body that names none). */
  code: string | null
  /** Seconds, when the relay sent a whole number of 1 to 180. */
  retryAfter: number | null
}

const MAX_REFUSAL_BYTES = 64 * 1024
const CODE = /^[a-z0-9_]{1,64}$/

/** Read a refusal body (at most 64 KiB, JSON `{"detail": {"code": …}}`): a known code with a status that fits it, or none. */
export function readRefusal(status: number, body: Uint8Array, retryAfterHeader: string | null): Refusal {
  let code: string | null = null
  if (body.length <= MAX_REFUSAL_BYTES) {
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown
      const detail = value && typeof value === 'object' && !Array.isArray(value) ? (value as { detail?: unknown }).detail : undefined
      const record = detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as Record<string, unknown>) : null
      const named = record?.code
      if (typeof named === 'string' && CODE.test(named)) {
        // A gate refusal is passed as exactly {"detail": {"code": C}}; the relay's own may name a `field` too.
        code = Object.prototype.hasOwnProperty.call(GATE_REFUSALS, named) && Object.keys(record!).length !== 1 ? null : named
      }
    } catch {
      code = null
    }
  }
  if (code !== null) {
    if (Object.prototype.hasOwnProperty.call(GATE_REFUSALS, code)) {
      // A gate refusal is only ever passed with its own status.
      if (GATE_REFUSALS[code] !== status) code = null
    } else if (!VALIDATOR_CODES.has(code) && !RELAY_CODES.has(code)) {
      code = null
    }
  }
  const seconds = retryAfterHeader !== null && /^[0-9]{1,3}$/.test(retryAfterHeader.trim()) ? Number(retryAfterHeader.trim()) : NaN
  return { status, code, retryAfter: seconds >= 1 && seconds <= 180 ? seconds : null }
}

export function resendAfter(refusal: Refusal): boolean {
  return RESEND_AFTER.some(([status, code]) => refusal.status === status && refusal.code === code)
}

/** The kinds a tool error carries (the chat's tool row and the model's tool result use the sentence). */
export type SearchErrorKind = 'rate_limited' | 'upstream_error' | 'model_unavailable' | 'bad_request' | 'tool_failed' | 'e2e_unavailable'

export const SEARCH_MESSAGES = {
  busy: 'Web search is busy right now. Try again in a moment.',
  tooFast: "You're searching too fast. Wait a moment, then try again.",
  unavailable: 'Web search is unavailable right now. Try again later.',
  limit: 'Web search has reached its usage limit for now. Try again later.',
  refused: 'Web search refused the request.',
  clock: "Web search refused the request because this device's clock is off. Set the clock (automatic time), then try again.",
  failed: 'Web search failed. Try again.',
  unverified: "The search server couldn't be verified, so the query was not sent.",
  ranOnce: "The search may have run, but its answer didn't arrive. Try again.",
  undecryptable: "The search answer couldn't be decrypted and was discarded.",
  empty: 'The search query was empty.',
  off: 'Web search is off.',
} as const

/** The fixed sentence and kind for an unsealed refusal. `resent`: the blob was sent a second time already. */
export function describeRefusal(refusal: Refusal, resent = false): { kind: SearchErrorKind; message: string } {
  const { status, code } = refusal
  if (resent && (code === 'e2e_v2_replayed' || code === 'e2e_v2_stale')) return { kind: 'upstream_error', message: SEARCH_MESSAGES.ranOnce }
  switch (code) {
    case 'e2e_v2_busy':
    case 'endpoint_busy':
    case 'endpoint_rate_limited':
    case 'endpoint_nonce_limit':
    case 'endpoint_limiter_unavailable':
    case 'search_busy':
    case 'endpoint_nonce_invalid':
    case 'endpoint_instance_not_ready':
      return { kind: 'rate_limited', message: SEARCH_MESSAGES.busy }
    case 'rate_limited':
      // This user's own limit (the relay's per-user minute); `search_busy` is the service's, for everyone.
      return { kind: 'rate_limited', message: SEARCH_MESSAGES.tooFast }
    case 'endpoint_monthly_limit':
    case 'endpoint_caller_monthly_limit':
      return { kind: 'rate_limited', message: SEARCH_MESSAGES.limit }
    case 'e2e_v2_stale':
    case 'e2e_v2_from_the_future':
      return { kind: 'bad_request', message: SEARCH_MESSAGES.clock }
    case 'e2e_v2_undecryptable':
    case 'e2e_v2_malformed':
    case 'e2e_v2_wrong_endpoint':
    case 'e2e_v2_wrong_instance':
    case 'e2e_v2_method':
    case 'e2e_v2_wrong_path':
    case 'e2e_v2_route_not_served':
    case 'e2e_v2_stream_mismatch':
    case 'e2e_v2_replayed':
    case 'invalid_request':
      return { kind: 'bad_request', message: SEARCH_MESSAGES.refused }
    case 'e2e_v2_app_failed':
    case 'e2e_v2_answer_too_large':
    case 'endpoint_response_too_large':
      return { kind: 'tool_failed', message: SEARCH_MESSAGES.failed }
    case 'e2e_v2_identity_unknown':
    case 'endpoint_instance_not_found':
    case 'endpoint_no_instance':
    case 'vm_attest_invalid':
    case 'vm_attest_unavailable':
    case 'vm_key_changed':
    case 'endpoint_upstream_error':
    case 'endpoint_upstream_failed':
    case 'endpoint_upstream_timeout':
    case 'search_unavailable':
    case 'upstream_unreachable':
    case 'upstream_error':
      return { kind: 'upstream_error', message: SEARCH_MESSAGES.unavailable }
  }
  if (status === 404) return { kind: 'model_unavailable', message: SEARCH_MESSAGES.off }
  if (status === 413) return { kind: 'bad_request', message: SEARCH_MESSAGES.refused }
  if (status === 429) return { kind: 'rate_limited', message: SEARCH_MESSAGES.busy }
  if (status >= 400 && status < 500) return { kind: 'bad_request', message: SEARCH_MESSAGES.refused }
  return { kind: 'upstream_error', message: SEARCH_MESSAGES.unavailable }
}

/** The fixed sentence for the search adapter's sealed error status (its body is not shown). */
export function describeSealedStatus(status: number): { kind: SearchErrorKind; message: string } {
  if (status === 429) return { kind: 'rate_limited', message: SEARCH_MESSAGES.busy }
  if (status >= 400 && status < 500) return { kind: 'bad_request', message: SEARCH_MESSAGES.refused }
  return { kind: 'tool_failed', message: SEARCH_MESSAGES.failed }
}
