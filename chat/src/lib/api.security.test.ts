/**
 * Request shapes with a security role: the step-up (a server-side record for
 * the session, spent by the route), ids bound into ciphertext, the raw public
 * snapshot, reencrypt, quota/rate-limit and size messages and live citation
 * frames.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { auth } from './auth'
import { UnsafeRedirectError } from './safe-urls'

type Call = [string, RequestInit]

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

let fetchMock: ReturnType<typeof vi.fn>
const calls = () => fetchMock.mock.calls as unknown as Call[]
const headerOf = (call: Call, name: string) => new Headers(call[1].headers as HeadersInit).get(name)

beforeEach(() => {
  // A signed-in session: its CSRF token from the session read.
  auth.setCsrfToken('csrf-token')
  fetchMock = vi.fn(async () => json({}))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

describe('step-up', () => {
  it('spends the session’s step-up: no token in a header, body or URL, the session’s CSRF token on each', async () => {
    // The reset issues a fresh session and answers with its CSRF token.
    fetchMock.mockImplementation(async () => json({ success: true, message: 'ok', csrf_token: 'csrf-token' }))
    await api.resetEncryptionPin()
    await api.rotateWrappedDek({ wrapped_dek: 'w', dek_salt: 's', dek_iterations: 1, dek_kdf: 'k', prev_fingerprint: 'fp' }, 'tok-2')
    await api.deleteWrappedDek('tok-3')
    const [reset, rotate, drop] = calls()
    expect(reset[0]).toBe('/api/chat/encryption-pin/reset')
    expect(JSON.parse(String(reset[1].body))).toEqual({ confirm: true })
    expect(rotate[0]).toBe('/api/chat/encryption/dek')
    expect(rotate[1].method).toBe('PUT')
    expect(drop[0]).toBe('/api/chat/encryption/dek?confirm=drop-v2')
    expect(drop[1].method).toBe('DELETE')
    for (const call of calls()) {
      expect(headerOf(call, 'X-Step-Up-Token')).toBeNull()
      expect(headerOf(call, 'X-CSRF-Token')).toBe('csrf-token')
      expect(call[0]).not.toContain('tok-')
      expect(String(call[1].body ?? '')).not.toContain('tok-')
    }
  })

  it('maps 403 step_up_required to StepUpRequiredError with the server sentence', async () => {
    fetchMock.mockImplementation(async () => json({ detail: { error: 'step_up_required', message: 'Confirm with Chutes first.' } }, 403))
    const err = await api.resetEncryptionPin().catch((e) => e)
    expect(err).toBeInstanceOf(api.StepUpRequiredError)
    expect(err.message).toBe('Confirm with Chutes first.')
  })

  it('takes the fresh session’s CSRF token a PIN reset answers with', async () => {
    fetchMock.mockImplementation(async () => json({ success: true, message: 'ok', csrf_token: 'csrf-after-reset' }))
    await api.resetEncryptionPin()
    expect(auth.getCsrfToken()).toBe('csrf-after-reset')
  })

  it('starts with a POST (never a GET a cross-site link could make), and test mode writes the step-up', async () => {
    fetchMock.mockImplementation(async () => json({ authorize_url: 'https://api.chutes.ai/idp/authorize?state=s' }))
    await expect(api.startStepUp('dek_rotate')).resolves.toBe('https://api.chutes.ai/idp/authorize?state=s')
    expect(calls()[0][0]).toBe('/api/chat/step-up/start')
    expect(calls()[0][1].method).toBe('POST')
    expect(headerOf(calls()[0], 'X-CSRF-Token')).toBe('csrf-token')
    expect(JSON.parse(String(calls()[0][1].body))).toEqual({ purpose: 'dek_rotate' })
    fetchMock.mockImplementation(async () => json({ detail: 'Refused' }, 403))
    await expect(api.startStepUp('pin_reset')).rejects.toMatchObject({ status: 403 })
    fetchMock.mockImplementation(async () => json({ authorize_url: 'https://api.chutes.ai.untrusted.example/idp/authorize' }))
    await expect(api.startStepUp('pin_reset')).rejects.toBeInstanceOf(UnsafeRedirectError)
    fetchMock.mockClear()
    fetchMock.mockImplementation(async () => json({}))
    await api.testStepUp('dek_delete')
    expect(calls()[0][0]).toBe('/api/chat/test/step-up')
    expect(JSON.parse(String(calls()[0][1].body))).toEqual({ purpose: 'dek_drop' })
  })
})

describe('deleting the chat account', () => {
  it('is a CSRF-checked POST that names nothing but the confirmation, with the step-up purpose as the server knows it', async () => {
    fetchMock.mockImplementation(async () => json({ success: true, message: 'Chat account deleted.', deleted_chats: 2 }))
    await expect(api.deleteAccount()).resolves.toMatchObject({ success: true, deleted_chats: 2 })
    const [call] = calls()
    expect(call[0]).toBe('/api/chat/account/delete')
    expect(call[1].method).toBe('POST')
    expect(JSON.parse(String(call[1].body))).toEqual({ confirm: true })
    expect(headerOf(call, 'X-CSRF-Token')).toBe('csrf-token')
    expect(headerOf(call, 'X-Step-Up-Token')).toBeNull()
    expect(api.SERVER_STEP_UP_PURPOSE.account_delete).toBe('account_delete')
  })

  it('maps 403 step_up_required to StepUpRequiredError, and keeps the server’s sentence for a 503', async () => {
    fetchMock.mockImplementation(async () => json({ detail: { error: 'step_up_required', message: 'Confirm with Chutes to continue.' } }, 403))
    await expect(api.deleteAccount()).rejects.toBeInstanceOf(api.StepUpRequiredError)
    fetchMock.mockImplementation(async () => json({ detail: 'Your chat account could not be deleted right now. Try again.' }, 503))
    await expect(api.deleteAccount()).rejects.toMatchObject({ status: 503, message: 'Your chat account could not be deleted right now. Try again.' })
  })

  it('a 200 is the answer, whatever its body', async () => {
    fetchMock.mockImplementation(async () => new Response('<html>', { status: 200 }))
    await expect(api.deleteAccount()).resolves.toMatchObject({ success: true })
  })
})

describe('the site session', () => {
  it('reads the session with this origin’s cookies, and a signed-out answer carries no token', async () => {
    fetchMock.mockImplementation(async () => json({ signed_in: false, csrf_token: 'ignored' }))
    await expect(api.getSession()).resolves.toEqual({ signed_in: false, csrf_token: null })
    expect(calls()[0][0]).toBe('/api/chat/session')
    expect(calls()[0][1].credentials).toBe('same-origin')
    expect(calls()[0][1].cache).toBe('no-store')
  })

  it('treats a 401 session read as signed out, and anything else that fails as an error', async () => {
    fetchMock.mockImplementation(async () => json({ detail: 'Sign in to continue.' }, 401))
    await expect(api.getSession()).resolves.toEqual({ signed_in: false })
    fetchMock.mockImplementation(async () => new Response('<html>', { status: 502 }))
    await expect(api.getSession()).rejects.toMatchObject({ status: 502 })
  })

  it('takes the test sign-in’s CSRF token from its answer', async () => {
    fetchMock.mockImplementation(async () => json({ signed_in: true, csrf_token: 'csrf-test-login', user: { id: 'test-chutes-e2e', chutes_user_id: 'test-chutes-e2e' } }))
    await api.testLogin('e2e')
    expect(calls()[0][0]).toBe('/api/chat/test/login')
    expect(JSON.parse(String(calls()[0][1].body))).toEqual({ username: 'e2e' })
    expect(auth.getCsrfToken()).toBe('csrf-test-login')
  })

  it('signs out at the site, then clears this browser and asks for Clear-Site-Data', async () => {
    auth.updateUser({ id: 'u1' } as never)
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }))
    await api.signOut()
    expect(calls().map((c) => [c[0], c[1].method])).toEqual([['/api/auth/logout', 'POST'], ['/auth/clear-site-data', 'POST']])
    expect(headerOf(calls()[0], 'X-CSRF-Token')).toBe('csrf-token')
    expect(auth.getUser()).toBeNull()
  })

  it('tries a sign-out the site refused once more, and reports one it never confirmed', async () => {
    vi.useFakeTimers()
    auth.updateUser({ id: 'u1' } as never)
    fetchMock.mockImplementation(async (url: string) => (url === '/api/auth/logout' ? json({ detail: 'busy' }, 503) : new Response(null, { status: 204 })))
    const pending = api.signOut()
    await vi.advanceTimersByTimeAsync(600)
    await expect(pending).resolves.toBe(false)
    expect(calls().filter((c) => c[0] === '/api/auth/logout')).toHaveLength(2)
    // This browser is signed out all the same, and /signin/ says what happened, once.
    expect(auth.getUser()).toBeNull()
    expect(calls().some((c) => c[0] === '/auth/clear-site-data')).toBe(true)
    expect(api.takeSignOutIncomplete()).toBe(true)
    expect(api.takeSignOutIncomplete()).toBe(false)
  })

  it('counts a sign-out the second try confirmed, and a 401 (no session left), as done', async () => {
    vi.useFakeTimers()
    let n = 0
    fetchMock.mockImplementation(async (url: string) => (url === '/api/auth/logout' ? (++n === 1 ? json({}, 429) : new Response(null, { status: 204 })) : new Response(null, { status: 204 })))
    const first = api.signOut()
    await vi.advanceTimersByTimeAsync(600)
    await expect(first).resolves.toBe(true)
    fetchMock.mockImplementation(async () => json({ detail: 'Sign in to continue.' }, 401))
    await expect(api.signOut()).resolves.toBe(true)
    expect(api.takeSignOutIncomplete()).toBe(false)
  })

  it('reads the session before a write when a fresh session was issued (PIN set)', async () => {
    fetchMock.mockImplementation(async (url: string) => (url === '/api/chat/session'
      ? json({ signed_in: true, csrf_token: 'csrf-new' })
      : json({ success: true, message: 'ok', chutes_user_id: 'c' })))
    await api.setEncryptionPin({ pinSalt: 's', testCiphertext: 'c', testIv: 'i', pinKdf: { alg: 'argon2id', m: 65536, t: 3, p: 1, v: 1 } })
    expect(auth.getCsrfToken()).toBeNull()
    await api.deleteChat('c1')
    expect(calls().map((c) => c[0])).toEqual(['/api/chat/encryption-pin/set', '/api/chat/session', '/api/chat/chats/c1'])
    expect(headerOf(calls()[2], 'X-CSRF-Token')).toBe('csrf-new')
  })
})

describe('request size (Cloud Run’s body limit)', () => {
  it('refuses a model request over 30 MiB before sending it', async () => {
    const big = 'x'.repeat(30 * 1024 * 1024)
    const errors: string[] = []
    await api.sendMessage({ chatId: 'c', message: big, messageHistory: [], model: 'm', maxTokens: 1, onChunk: () => {}, onDone: () => {}, onError: (e) => { errors.push(e) } })
    expect(errors).toEqual([api.REQUEST_TOO_LARGE_MESSAGE])
    await expect(api.generateImage({ model: 'm', prompt: 'p', input_images: [big] })).rejects.toMatchObject({ status: 413 })
    await expect(api.summarizeChatNow({ chatId: 'c', messageHistory: [{ role: 'user', content: big }] })).rejects.toMatchObject({ status: 413 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('counts UTF-8 bytes, not characters', () => {
    expect(api.modelRequestTooLarge('é'.repeat(15 * 1024 * 1024))).toBe(false)
    expect(api.modelRequestTooLarge('é'.repeat(15 * 1024 * 1024 + 1))).toBe(true)
  })
})

describe('message store (the id is in the associated data)', () => {
  const params = { chatId: 'c', sender: 'user' as const, encryptedContent: 'ct', iv: 'iv', salt: '', enc_version: 3 }

  it('requires a client_id', async () => {
    await expect(api.storeMessage(params)).rejects.toThrow(/client_id/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a store the server put under another id (it could never decrypt)', async () => {
    fetchMock.mockImplementation(async () => json({ id: 'server-picked', status: 'stored' }))
    await expect(api.storeMessage({ ...params, client_id: 'mine' })).rejects.toThrow(/another id/)
  })

  it('waits as the server asks on 429 and tries again', async () => {
    vi.useFakeTimers()
    let n = 0
    fetchMock.mockImplementation(async () => (++n === 1 ? json({ detail: 'Too many requests.' }, 429, { 'Retry-After': '2' }) : json({ id: 'mine', status: 'stored' })))
    const pending = api.storeMessage({ ...params, client_id: 'mine' })
    await vi.advanceTimersByTimeAsync(1_900)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    await expect(pending).resolves.toMatchObject({ id: 'mine' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('fork/duplicate rebinding and shares', () => {
  it('reencrypt posts {chat_id, messages[{id, encrypted_content, iv, salt: "", enc_version}]}', async () => {
    fetchMock.mockImplementation(async () => json({ updated: 1 }))
    await api.reencryptMessages('chat-1', [{ id: 'm1', encrypted_content: 'ct', iv: 'iv', enc_version: 3 }])
    expect(calls()[0][0]).toMatch(/\/messages\/batch\/reencrypt$/)
    expect(JSON.parse(String(calls()[0][1].body))).toEqual({ chat_id: 'chat-1', messages: [{ id: 'm1', encrypted_content: 'ct', iv: 'iv', salt: '', enc_version: 3 }] })
  })

  it('reads a public share as metadata plus the raw snapshot bytes, without credentials', async () => {
    fetchMock.mockImplementation(async (url: string) => (String(url).endsWith('/snapshot')
      ? new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
      : json({ id: 'abc', snapshot_iv: 'iv', snapshot_size: 3, snapshot_etag: '"e"', enc_version: 1, created_at: 't', expires_at: null, files: [] })))
    const share = await api.getPublicShare('abc')
    expect(Array.from(share.snapshot_ciphertext)).toEqual([1, 2, 3])
    expect(share.snapshot_iv).toBe('iv')
    expect(calls().map((c) => c[0])).toEqual([expect.stringMatching(/\/public\/shares\/abc$/), expect.stringMatching(/\/public\/shares\/abc\/snapshot$/)])
    for (const call of calls()) {
      expect(call[1].credentials).toBe('omit')
      expect(headerOf(call, 'Authorization')).toBeNull()
    }
  })
})

describe('limits and live citations', () => {
  it('has a sentence for 413 and 429 when the server sends none', () => {
    expect(api.limitErrorMessage(413)).toMatch(/storage is full/)
    expect(api.limitErrorMessage(429)).toMatch(/Too many requests/)
    expect(api.limitErrorMessage(400)).toBeUndefined()
  })

  it('drops non-web citation links from live /send frames', async () => {
    const body = [
      { type: 'citations', sources: [{ url: 'javascript:alert(1)', title: 'script' }, { url: 'data:text/html,x' }, { url: 'https://ok.example', title: 'ok' }] },
      { type: 'done', full_response: 'x', generation_id: 'g', user_message_id: 'u', assistant_message_id: 'a' },
    ].map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')
    fetchMock.mockImplementation(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    const citations: unknown[] = []
    await api.sendMessage({
      chatId: 'c', message: 'm', messageHistory: [], model: 'm', maxTokens: 1,
      onCitations: (s) => citations.push(...s), onChunk: () => {}, onDone: () => {}, onError: (e) => { throw new Error(e) },
    })
    expect(citations).toEqual([{ url: 'https://ok.example', title: 'ok' }])
  })
})
