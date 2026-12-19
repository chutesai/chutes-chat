/**
 * The search relay's unsealed refusals: the gate's 15 bodies (testdata/e2e_v2.json `refusal_bodies` and
 * `relay_passes`) and the validator's and relay's codes, each read to a known code and a fixed sentence.
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeRefusal, describeSealedStatus, GATE_REFUSALS, readRefusal, resendAfter, SEARCH_MESSAGES, VALIDATOR_CODES } from './refusals'

const V = JSON.parse(readFileSync(new URL('./testdata/e2e_v2.json', import.meta.url), 'utf8'))
const bytes = (text: string) => new TextEncoder().encode(text)
const ALL_MESSAGES = new Set<string>(Object.values(SEARCH_MESSAGES))

describe('the gate’s 15 refusal bodies', () => {
  it('are the codes this client knows, each with its status', () => {
    expect(Object.keys(GATE_REFUSALS).sort()).toEqual([...V.relay_passes.codes].sort())
    expect(Object.keys(V.refusal_bodies).sort()).toEqual(Object.keys(GATE_REFUSALS).sort())
  })

  it('each reads to its code with its status, and to none with another status', () => {
    for (const [code, body] of Object.entries(V.refusal_bodies as Record<string, string>)) {
      const status = GATE_REFUSALS[code]!
      expect(readRefusal(status, bytes(body), null), code).toEqual({ status, code, retryAfter: null })
      expect(readRefusal(status === 400 ? 403 : 400, bytes(body), null).code, code).toBeNull()
      const { message } = describeRefusal({ status, code, retryAfter: null })
      expect(ALL_MESSAGES.has(message), code).toBe(true)
    }
  })

  it('keeps Retry-After only as a whole number of 1 to 180 seconds', () => {
    const busy = bytes(V.refusal_bodies.e2e_v2_busy)
    expect(readRefusal(503, busy, '118').retryAfter).toBe(118)
    for (const value of ['0', '181', '1.5', 'soon', '']) expect(readRefusal(503, busy, value).retryAfter).toBeNull()
  })

  it('the relay_passes examples: an unknown code and a gate code with an extra field are no code', () => {
    const [busyy, extra, spaced] = V.relay_passes.refused_examples
    expect(readRefusal(busyy.status, bytes(busyy.body), null).code).toBeNull()
    expect(readRefusal(extra.status, bytes(extra.body), null).code).toBeNull()
    // Byte-exactness ("not the exact compact bytes") is the validator's rule on the VM's answer: the browser reads our
    // relay's JSON, and the code alone never shows anything but its fixed sentence.
    expect(readRefusal(spaced.status, bytes(spaced.body), null).code).toBe('e2e_v2_stale')
  })

  it('an unknown code, or a body that names none, is no code (only the status speaks)', () => {
    const [busyy] = V.relay_passes.refused_examples
    expect(readRefusal(busyy.status, bytes(busyy.body), null).code).toBeNull()
    for (const body of ['', 'not json', '{"detail": "text from the relay"}', '{"detail": {"code": "Shout Loud"}}', '[]']) {
      expect(readRefusal(502, bytes(body), null).code, body).toBeNull()
    }
    expect(describeRefusal({ status: 502, code: null, retryAfter: null }).message).toBe(SEARCH_MESSAGES.unavailable)
    expect(describeRefusal({ status: 418, code: null, retryAfter: null }).message).toBe(SEARCH_MESSAGES.refused)
    expect(describeRefusal({ status: 404, code: null, retryAfter: null }).message).toBe(SEARCH_MESSAGES.off)
  })
})

describe('the validator’s and the relay’s codes', () => {
  it('are known with any status the relay passes, and each has a fixed sentence', () => {
    for (const code of [...VALIDATOR_CODES, 'rate_limited', 'search_unavailable', 'upstream_error', 'upstream_unreachable', 'invalid_request']) {
      const read = readRefusal(503, bytes(JSON.stringify({ detail: { code } })), null)
      expect(read.code, code).toBe(code)
      expect(ALL_MESSAGES.has(describeRefusal(read).message), code).toBe(true)
    }
  })

  it('tells this user’s limit (rate_limited) from the service’s (search_busy)', () => {
    expect(describeRefusal(readRefusal(429, bytes('{"detail":{"code":"rate_limited"}}'), '30'))).toEqual({ kind: 'rate_limited', message: SEARCH_MESSAGES.tooFast })
    expect(describeRefusal(readRefusal(429, bytes('{"detail":{"code":"search_busy"}}'), '2'))).toEqual({ kind: 'rate_limited', message: SEARCH_MESSAGES.busy })
  })

  it('resends only after a refused nonce or an instance that is not ready', () => {
    expect(resendAfter({ status: 403, code: 'endpoint_nonce_invalid', retryAfter: null })).toBe(true)
    expect(resendAfter({ status: 409, code: 'endpoint_instance_not_ready', retryAfter: null })).toBe(true)
    expect(resendAfter({ status: 409, code: 'e2e_v2_replayed', retryAfter: null })).toBe(false)
    expect(resendAfter({ status: 503, code: 'endpoint_nonce_invalid', retryAfter: null })).toBe(false)
  })

  it('after a resend, replayed or stale means the search ran at most once', () => {
    expect(describeRefusal({ status: 409, code: 'e2e_v2_replayed', retryAfter: null }, true).message).toBe(SEARCH_MESSAGES.ranOnce)
    expect(describeRefusal({ status: 400, code: 'e2e_v2_stale', retryAfter: null }, true).message).toBe(SEARCH_MESSAGES.ranOnce)
    // A first attempt refused as stale: this device's clock is behind.
    expect(describeRefusal({ status: 400, code: 'e2e_v2_stale', retryAfter: null }).message).toBe(SEARCH_MESSAGES.clock)
  })

  it('the adapter’s sealed errors are fixed sentences by status', () => {
    expect(describeSealedStatus(400).message).toBe(SEARCH_MESSAGES.refused)
    expect(describeSealedStatus(429).message).toBe(SEARCH_MESSAGES.busy)
    expect(describeSealedStatus(502).message).toBe(SEARCH_MESSAGES.failed)
  })
})
