/**
 * Destructive key operations need a fresh Chutes sign-in first. The step-up is a server-side record the IdP callback
 * writes for this session and purpose: test mode writes it through the dev route; otherwise a CSRF-checked POST
 * starts it, the browser goes to its authorize URL (https on the IdP origin only) and remembers which operation it
 * started.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mode = vi.hoisted(() => ({ test: false }))
vi.mock('@/lib/config', () => ({
  config: {
    API_URL: '/api/chat',
    get TEST_MODE() { return mode.test },
  },
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  testStepUp: vi.fn(),
  resetEncryptionPin: vi.fn(),
}))

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { takePinResetNotice } from '@/lib/session-key'
import { STEP_UP_PENDING_TTL_MS, beginStepUp, completeStepUp, rememberStepUpPurpose, takeStepUpPurpose } from './step-up'

let assigned: string[]
let posted: Array<{ url: string; init: RequestInit }>
let authorizeUrl: unknown

beforeEach(() => {
  mode.test = false
  assigned = []
  posted = []
  authorizeUrl = 'https://api.chutes.ai/idp/authorize?client_id=c&state=s1'
  auth.setCsrfToken('csrf-1')
  vi.stubGlobal('location', { ...window.location, href: 'http://localhost/unlock/', assign: (url: string) => { assigned.push(url) } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    posted.push({ url, init })
    return new Response(JSON.stringify({ authorize_url: authorizeUrl }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('beginStepUp', () => {
  it('in test mode writes the step-up through the dev route, no IdP', async () => {
    mode.test = true
    vi.mocked(api.testStepUp).mockResolvedValue()
    await expect(beginStepUp('pin_reset')).resolves.toEqual({ kind: 'ready' })
    expect(api.testStepUp).toHaveBeenCalledWith('pin_reset')
    expect(posted).toEqual([])
    expect(assigned).toEqual([])
  })

  it('otherwise starts it with a CSRF-checked POST, goes to the IdP and remembers what it is for', async () => {
    await expect(beginStepUp('pin_reset')).resolves.toEqual({ kind: 'redirect' })
    expect(posted).toHaveLength(1)
    expect(posted[0].url).toBe('/api/chat/step-up/start')
    expect(posted[0].init.method).toBe('POST')
    expect(new Headers(posted[0].init.headers).get('X-CSRF-Token')).toBe('csrf-1')
    expect(JSON.parse(String(posted[0].init.body))).toEqual({ purpose: 'pin_reset' })
    expect(assigned).toEqual(['https://api.chutes.ai/idp/authorize?client_id=c&state=s1'])
    expect(takeStepUpPurpose('pin_reset')).toBe('pin_reset')
    expect(takeStepUpPurpose('pin_reset')).toBeNull() // used up
  })

  it('names the DEK drop by the server’s purpose', async () => {
    await beginStepUp('dek_delete')
    expect(JSON.parse(String(posted[0].init.body))).toEqual({ purpose: 'dek_drop' })
    expect(takeStepUpPurpose('dek_drop')).toBe('dek_delete')
  })

  it.each([
    ['another origin', 'https://untrusted.example/idp/authorize'],
    ['http on the IdP host', 'http://api.chutes.ai/idp/authorize'],
    ['a same-site path', '/api/auth/oauth/start?intent=step_up&purpose=pin_reset'],
    ['javascript:', 'javascript:alert(1)'],
    ['no URL at all', undefined],
  ])('refuses an authorize URL that is %s, going nowhere and remembering nothing', async (_label, url) => {
    authorizeUrl = url
    await expect(beginStepUp('pin_reset')).rejects.toMatchObject({ name: 'UnsafeRedirectError' })
    expect(assigned).toEqual([])
    expect(localStorage.getItem('chutes_chat_step_up_purpose')).toBeNull()
  })
})

describe('takeStepUpPurpose (the callback finishes only what this browser started)', () => {
  it('refuses a return for another purpose, and uses the marker up', () => {
    rememberStepUpPurpose('dek_rotate')
    expect(takeStepUpPurpose('pin_reset')).toBeNull()
    expect(takeStepUpPurpose('dek_rotate')).toBeNull()
  })

  it('refuses a crafted link when nothing was started', () => {
    expect(takeStepUpPurpose('pin_reset')).toBeNull()
  })

  it('expires with the sign-in it waits for', () => {
    const start = 1_000_000
    rememberStepUpPurpose('pin_reset', start)
    expect(takeStepUpPurpose('pin_reset', start + STEP_UP_PENDING_TTL_MS)).toBeNull()
    rememberStepUpPurpose('pin_reset', start)
    expect(takeStepUpPurpose('pin_reset', start + STEP_UP_PENDING_TTL_MS - 1)).toBe('pin_reset')
  })

  it('treats corrupt storage as nothing pending', () => {
    localStorage.setItem('chutes_chat_step_up_purpose', 'not json')
    expect(takeStepUpPurpose('pin_reset')).toBeNull()
    localStorage.setItem('chutes_chat_step_up_purpose', JSON.stringify({ purpose: 'wipe_everything', expires: Date.now() + 1000 }))
    expect(takeStepUpPurpose('wipe_everything')).toBeNull()
  })
})

describe('completeStepUp', () => {
  it('resets the PIN with this session’s step-up, then clears this browser’s old key data', async () => {
    auth.updateUser({ id: 'u1' } as never)
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    vi.mocked(api.resetEncryptionPin).mockResolvedValue({ success: true, message: 'ok' })
    await expect(completeStepUp('pin_reset')).resolves.toEqual({ kind: 'pin_reset' })
    expect(api.resetEncryptionPin).toHaveBeenCalledWith()
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).toBeNull()
    expect(takePinResetNotice()).toBe(true)
    unsubscribe()
  })

  it('does nothing for a purpose it cannot finish', async () => {
    await expect(completeStepUp(null)).resolves.toEqual({ kind: 'unsupported', purpose: null })
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
  })
})
