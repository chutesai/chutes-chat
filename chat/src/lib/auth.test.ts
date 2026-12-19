/**
 * The session client (a server-side session in an HttpOnly cookie): cookies only on this origin, the CSRF token on
 * every write (read from the session when this tab has none, and once more after the site refuses a stale one), a 401
 * is a sign-out that runs every cleanup, and nothing credential-like is kept in storage.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_STORAGE_KEYS, CSRF_REFUSAL_DETAIL, SESSION_KEY_STORAGE_KEY, auth, type User } from './auth'

const USER: User = { id: 'user-1', chutes_user_id: 'chutes-1', chutes_username: 'alex', chutes_connected: true, has_encryption_pin: true, is_active: true }

type Call = { url: string; init: RequestInit; headers: Headers }
let calls: Call[]
let respond: (call: Call) => Response | Promise<Response>

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const session = (csrf: string) => json({ signed_in: true, csrf_token: csrf, user: { chutes_user_id: 'chutes-1' } })

beforeEach(() => {
  calls = []
  respond = () => json({ ok: true })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init, headers: new Headers(init.headers as HeadersInit | undefined) }
    calls.push(call)
    return respond(call)
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  auth._resetForTests()
})

describe('requests in the session', () => {
  it('send the cookies of this origin only, and no CSRF header on reads', async () => {
    auth.setCsrfToken('csrf-1')
    await auth.authFetch('/api/chat/chats/')
    expect(calls).toHaveLength(1)
    expect(calls[0].init.credentials).toBe('same-origin')
    expect(calls[0].headers.has('X-CSRF-Token')).toBe(false)
    expect(calls[0].headers.has('Authorization')).toBe(false)
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('carry the session’s CSRF token on a %s', async (method) => {
    auth.setCsrfToken('csrf-1')
    await auth.authFetch('/api/chat/chats/', { method, body: '{}', headers: { 'Content-Type': 'application/json' } })
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.get('X-CSRF-Token')).toBe('csrf-1')
    // The caller's headers are kept.
    expect(calls[0].headers.get('Content-Type')).toBe('application/json')
  })

  it('read the session for the token when this tab has none, once for concurrent writes', async () => {
    respond = (call) => (call.url === '/api/chat/session' ? session('csrf-fresh') : json({ ok: true }))
    await Promise.all([
      auth.authFetch('/api/chat/chats/', { method: 'POST', body: '{}' }),
      auth.authFetch('/api/chat/files', { method: 'POST', body: '{}' }),
    ])
    expect(calls.filter((c) => c.url === '/api/chat/session')).toHaveLength(1)
    const writes = calls.filter((c) => c.url !== '/api/chat/session')
    expect(writes.map((c) => c.headers.get('X-CSRF-Token'))).toEqual(['csrf-fresh', 'csrf-fresh'])
    expect(auth.getCsrfToken()).toBe('csrf-fresh')
  })

  it('send the write once more with the current token after the site refuses a stale one', async () => {
    auth.setCsrfToken('csrf-stale')
    respond = (call) => {
      if (call.url === '/api/chat/session') return session('csrf-new')
      return call.headers.get('X-CSRF-Token') === 'csrf-new' ? json({ ok: true }) : json({ detail: CSRF_REFUSAL_DETAIL }, 403)
    }
    const response = await auth.authFetch('/api/chat/chats/', { method: 'POST', body: '{"a":1}' })
    expect(response.status).toBe(200)
    const writes = calls.filter((c) => c.url !== '/api/chat/session')
    expect(writes.map((c) => c.headers.get('X-CSRF-Token'))).toEqual(['csrf-stale', 'csrf-new'])
    expect(writes[1].init.body).toBe('{"a":1}')
  })

  it('never retry another 403 (a refusal of the request itself)', async () => {
    auth.setCsrfToken('csrf-1')
    respond = () => json({ detail: { error: 'step_up_required', message: 'Confirm it’s you' } }, 403)
    const response = await auth.authFetch('/api/chat/encryption-pin/reset', { method: 'POST', body: '{}' })
    expect(response.status).toBe(403)
    expect(calls).toHaveLength(1)
  })

  it('never retry a write whose body can only be sent once', async () => {
    auth.setCsrfToken('csrf-stale')
    respond = (call) => (call.url === '/api/chat/session' ? session('csrf-new') : json({ detail: CSRF_REFUSAL_DETAIL }, 403))
    const body = new ReadableStream({ start(controller) { controller.close() } })
    const response = await auth.authFetch('/api/chat/files/x/blob', { method: 'PUT', body, duplex: 'half' } as RequestInit)
    expect(response.status).toBe(403)
    expect(calls.filter((c) => c.url !== '/api/chat/session')).toHaveLength(1)
  })

  it('send the test-mode header only in a test-mode build', async () => {
    await auth.authFetch('/api/chat/models')
    expect(calls[0].headers.has('X-Chutes-Chat-Test-Mode')).toBe(false)
  })

  it('let a network failure reach the caller', async () => {
    respond = () => { throw new TypeError('Failed to fetch') }
    await expect(auth.authFetch('/api/chat/models')).rejects.toThrow('Failed to fetch')
  })
})

describe('a 401 is a sign-out', () => {
  it('clears the session in this browser and runs every cleanup', async () => {
    auth.updateUser(USER)
    auth.setCsrfToken('csrf-1')
    const cleaned = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleaned)
    respond = () => json({ detail: 'Sign in to continue.' }, 401)
    const response = await auth.authFetch('/api/chat/chats/')
    expect(response.status).toBe(401)
    expect(cleaned).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).toBeNull()
    expect(auth.getCsrfToken()).toBeNull()
    expect(localStorage.getItem(AUTH_STORAGE_KEYS.user)).toBeNull()
    unsubscribe()
  })

  it('runs no cleanup when this browser was not signed in', async () => {
    const cleaned = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleaned)
    respond = () => json({ detail: 'Sign in to continue.' }, 401)
    await auth.authFetch('/api/chat/chats/')
    expect(cleaned).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('is only an answer for optional requests (the public share viewer)', async () => {
    auth.updateUser(USER)
    const cleaned = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleaned)
    respond = () => json({ detail: 'Sign in to continue.' }, 401)
    const response = await auth.optionalAuthFetch('/api/chat/shares')
    expect(response.status).toBe(401)
    expect(cleaned).not.toHaveBeenCalled()
    expect(auth.getUser()).toEqual(USER)
    unsubscribe()
  })
})

describe('what the browser keeps', () => {
  it('keeps the signed-in user’s ids (never a credential) for other tabs', () => {
    auth.updateUser(USER)
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEYS.user)!)).toEqual(USER)
    // A fresh tab of the same browser reads it back.
    auth._resetForTests()
    expect(auth.getUser()).toEqual(USER)
    expect(auth.isAuthenticated()).toBe(true)
    // The CSRF token lives in this tab's memory only.
    auth.setCsrfToken('csrf-1')
    expect(JSON.stringify({ ...localStorage })).not.toContain('csrf-1')
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('csrf-1')
  })

  it('ignores an unreadable stored user', () => {
    localStorage.setItem(AUTH_STORAGE_KEYS.user, 'not json')
    expect(auth.getUser()).toBeNull()
    localStorage.setItem(AUTH_STORAGE_KEYS.user, JSON.stringify({ chutes_user_id: 'no id' }))
    expect(auth.getUser()).toBeNull()
  })

  it('clearAuth removes the user, the older client’s token keys and a legacy PIN key, and notifies subscribers', () => {
    auth.updateUser(USER)
    for (const key of [AUTH_STORAGE_KEYS.accessToken, AUTH_STORAGE_KEYS.refreshToken, 'chutes_chat_auth_refresh_transition', 'chutes_chat_auth_refresh_lease', SESSION_KEY_STORAGE_KEY]) {
      localStorage.setItem(key, 'left by an older build')
    }
    const first = vi.fn()
    const second = vi.fn(() => { throw new Error('a cleaner that throws') })
    const third = vi.fn()
    const unsubscribe = [auth.onAuthCleared(first), auth.onAuthCleared(second), auth.onAuthCleared(third)]
    auth.clearAuth()
    expect(localStorage.length).toBe(0)
    // One cleaner throwing doesn't stop the others.
    expect(first).toHaveBeenCalledTimes(1)
    expect(third).toHaveBeenCalledTimes(1)
    unsubscribe.forEach((u) => u())
    auth.clearAuth()
    expect(first).toHaveBeenCalledTimes(1)
  })
})
