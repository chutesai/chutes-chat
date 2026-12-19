/**
 * Test-only: an in-memory stand-in for the endpoints the share-link and
 * chat-copy code calls (chats incl. fork/duplicate, message
 * store/tree/content/reencrypt, files, shares and the public share routes),
 * installed as `fetch`, with the backend's shapes (enc_version 3,
 * client-chosen share ids, the raw `/snapshot` route) under `/api/chat`.
 * Users are told apart by their session, which stands in for the site's
 * HttpOnly session cookie: `signIn(session)` sets this browser's cookie, and
 * a request sent with `credentials: 'omit'` carries none. Writes need the
 * session's CSRF token (`GET /api/chat/session`), as on the site. Like the
 * real server it only ever sees ciphertext; tests inspect `requests` to
 * prove that.
 */

import { vi } from 'vitest'

export interface FakeRequest {
  method: string
  path: string
  body: string
  headers: Headers
  credentials?: RequestCredentials
}

interface FakeMessage {
  id: string
  chat_id: string
  sender: 'user' | 'assistant'
  model: string | null
  encrypted_content: string
  iv: string
  enc_version: number
  parent_message_id: string | null
  timestamp: string
  file_ids: string[]
  is_edited?: boolean
}

interface FakeChat {
  id: string
  owner: string
  title_encrypted: string | null
  title_iv: string | null
  title_enc_version: number | null
  system_prompt_encrypted?: string | null
  system_prompt_iv?: string | null
  system_prompt_enc_version?: number | null
  cached_summary_encrypted?: string | null
  cached_summary_iv?: string | null
  cached_summary_enc_version?: number | null
  cached_summary_message_ids?: string[] | null
  active: string | null
  parent_chat_id?: string | null
  fork_message_id?: string | null
}

interface FakeFile {
  id: string
  owner: string
  purpose: string
  size: number
  thumbnail_of: string | null
  blob?: Uint8Array
  completion?: Record<string, unknown>
}

interface FakeShare {
  id: string
  owner: string
  chat_id: string
  body: Record<string, unknown>
  file_ids: string[]
  revoked: boolean
  created_at: string
}

/** The site's answer to a write with a stale or missing CSRF token (lib/auth.ts retries once). */
const CSRF_REFUSAL = 'Refresh the page and try again.'

export function installFakeShareBackend(sessions: Record<string, string>) {
  let cookie: string | null = null
  const csrfOf = (user: string) => `csrf-${user}`
  const chats = new Map<string, FakeChat>()
  const messages = new Map<string, FakeMessage>()
  const files = new Map<string, FakeFile>()
  const shares = new Map<string, FakeShare>()
  const requests: FakeRequest[] = []
  let seq = 0
  const nextId = (prefix: string) => `${prefix}-${++seq}`

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const notFound = () => json({ detail: 'Not found' }, 404)

  const fileRecord = (file: FakeFile) => {
    const thumb = [...files.values()].find((f) => f.thumbnail_of === file.id && f.completion)
    return {
      id: file.id, file_id: file.id, purpose: file.purpose, size: file.size, thumbnail_of: file.thumbnail_of,
      ...file.completion,
      download: { url: `/api/chat/files/${file.id}/blob`, auth: true },
      thumbnail: thumb ? { id: thumb.id, size: thumb.size, ...thumb.completion, download: { url: `/api/chat/files/${thumb.id}/blob`, auth: true } } : null,
    }
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers as HeadersInit | undefined)
    const body = typeof init?.body === 'string' ? init.body : ''
    const path = url.pathname.replace(/^\/api\/chat/, '')
    requests.push({ method, path, body, headers, credentials: init?.credentials })
    const user = init?.credentials === 'omit' || !cookie ? null : sessions[cookie] ?? null
    const parsed = () => JSON.parse(body || '{}')

    if (path === '/session' && method === 'GET') {
      return json(user ? { signed_in: true, csrf_token: csrfOf(user), user: { chutes_user_id: `chutes-${user}` }, has_encryption_pin: true } : { signed_in: false })
    }

    // --- public (no auth) ---
    let m = /^\/public\/shares\/([^/]+)$/.exec(path)
    if (m && method === 'GET') {
      const share = shares.get(m[1])
      if (!share || share.revoked) return json({ detail: 'Share not found' }, 404)
      // Metadata only; the ciphertext is the /snapshot route.
      return json({
        id: share.id, snapshot_iv: share.body.snapshot_iv,
        snapshot_size: String(share.body.snapshot_encrypted).length, snapshot_etag: `"${share.id}"`,
        enc_version: share.body.enc_version, created_at: share.created_at, expires_at: share.body.expires_at ?? null,
        files: share.file_ids.filter((id) => files.has(id)).map((id) => ({ file_id: id, size: files.get(id)!.size })),
      })
    }
    m = /^\/public\/shares\/([^/]+)\/snapshot$/.exec(path)
    if (m && method === 'GET') {
      const share = shares.get(m[1])
      if (!share || share.revoked) return json({ detail: 'Share not found' }, 404)
      const raw = Uint8Array.from(atob(String(share.body.snapshot_encrypted)), (c) => c.charCodeAt(0))
      return new Response(raw as BodyInit, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }
    m = /^\/public\/shares\/([^/]+)\/files\/([^/]+)$/.exec(path)
    if (m && method === 'GET') {
      const share = shares.get(m[1])
      const file = files.get(m[2])
      if (!share || share.revoked || !share.file_ids.includes(m[2]) || !file?.blob) return json({ detail: 'Share not found' }, 404)
      return new Response(file.blob as BodyInit, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }

    if (!user) return json({ detail: 'Sign in to continue.' }, 401)
    if (method !== 'GET' && method !== 'HEAD' && headers.get('X-CSRF-Token') !== csrfOf(user)) return json({ detail: CSRF_REFUSAL }, 403)

    // --- chats ---
    const chatJson = (chat: FakeChat) => ({
      id: chat.id, title_encrypted: chat.title_encrypted, title_iv: chat.title_iv, title_enc_version: chat.title_enc_version,
      system_prompt_encrypted: chat.system_prompt_encrypted ?? null, system_prompt_iv: chat.system_prompt_iv ?? null,
      system_prompt_enc_version: chat.system_prompt_enc_version ?? null,
      cached_summary_encrypted: chat.cached_summary_encrypted ?? null, cached_summary_iv: chat.cached_summary_iv ?? null,
      cached_summary_enc_version: chat.cached_summary_enc_version ?? null, cached_summary_message_ids: chat.cached_summary_message_ids ?? null,
      active_message_id: chat.active, parent_chat_id: chat.parent_chat_id ?? null, fork_message_id: chat.fork_message_id ?? null,
      model_settings: {},
    })
    if (path === '/chats/' && method === 'POST') {
      const b = parsed()
      const id = nextId('chat')
      const chat: FakeChat = { id, owner: user, title_encrypted: b.title_encrypted ?? null, title_iv: b.title_iv ?? null, title_enc_version: b.title_enc_version ?? null, active: null }
      chats.set(id, chat)
      return json(chatJson(chat))
    }
    m = /^\/chats\/([^/]+)\/(fork|duplicate)$/.exec(path)
    if (m && method === 'POST') {
      // Copies rows with new ids and the ciphertext as-is, as the server does.
      const source = chats.get(m[1])
      if (!source || source.owner !== user) return notFound()
      const all = [...messages.values()].filter((msg) => msg.chat_id === source.id)
      let picked = all
      let active = source.active
      if (m[2] === 'fork') {
        const target = parsed().message_id as string
        if (!all.some((msg) => msg.id === target)) return json({ detail: 'Message not found in this chat' }, 404)
        const path: FakeMessage[] = []
        let cursor: string | null = target
        while (cursor) {
          const msg: FakeMessage = messages.get(cursor)!
          path.unshift(msg)
          cursor = msg.parent_message_id
        }
        picked = path
        active = target
      }
      const id = nextId('chat')
      const map = new Map(picked.map((msg) => [msg.id, `${msg.id}-copy-${id}`]))
      for (const msg of picked) {
        messages.set(map.get(msg.id)!, { ...msg, id: map.get(msg.id)!, chat_id: id, parent_message_id: msg.parent_message_id ? map.get(msg.parent_message_id) ?? null : null })
      }
      const summaryIds = source.cached_summary_message_ids?.map((sid) => map.get(sid))
      const keepSummary = Boolean(summaryIds?.length && summaryIds.every(Boolean))
      const copy: FakeChat = {
        ...source, id, active: active ? map.get(active) ?? null : null,
        cached_summary_encrypted: keepSummary ? source.cached_summary_encrypted : null,
        cached_summary_iv: keepSummary ? source.cached_summary_iv : null,
        cached_summary_enc_version: keepSummary ? source.cached_summary_enc_version : null,
        cached_summary_message_ids: keepSummary ? summaryIds as string[] : null,
        parent_chat_id: m[2] === 'fork' ? source.id : null,
        fork_message_id: m[2] === 'fork' ? (parsed().message_id as string) : null,
      }
      chats.set(id, copy)
      return json(chatJson(copy))
    }
    m = /^\/chats\/([^/]+)\/title$/.exec(path)
    if (m && method === 'PATCH') {
      const chat = chats.get(m[1])
      if (!chat || chat.owner !== user) return notFound()
      const b = parsed()
      Object.assign(chat, { title_encrypted: b.title_encrypted, title_iv: b.title_iv, title_enc_version: b.title_encrypted ? b.title_enc_version : null })
      return json({ title_encrypted: chat.title_encrypted, title_iv: chat.title_iv, title_enc_version: chat.title_enc_version })
    }
    m = /^\/chats\/([^/]+)\/system-prompt$/.exec(path)
    if (m && method === 'PUT') {
      const chat = chats.get(m[1])
      if (!chat || chat.owner !== user) return notFound()
      const b = parsed() ?? {}
      Object.assign(chat, { system_prompt_encrypted: b.system_prompt_encrypted ?? null, system_prompt_iv: b.system_prompt_iv ?? null, system_prompt_enc_version: b.system_prompt_enc_version ?? null })
      return json(chatJson(chat))
    }
    m = /^\/chats\/([^/]+)\/cached-summary$/.exec(path)
    if (m && (method === 'PATCH' || method === 'DELETE')) {
      const chat = chats.get(m[1])
      if (!chat || chat.owner !== user) return notFound()
      const b = method === 'PATCH' ? parsed() : {}
      Object.assign(chat, {
        cached_summary_encrypted: b.encrypted_content ?? null, cached_summary_iv: b.iv ?? null,
        cached_summary_enc_version: b.enc_version ?? null, cached_summary_message_ids: b.message_ids ?? null,
      })
      return json({})
    }
    m = /^\/chats\/([^/]+)$/.exec(path)
    if (m) {
      const chat = chats.get(m[1])
      if (!chat || chat.owner !== user) return notFound()
      if (method === 'DELETE') {
        for (const msg of [...messages.values()]) if (msg.chat_id === chat.id) messages.delete(msg.id)
        chats.delete(chat.id)
        return json({ message: 'deleted' })
      }
      return json(chatJson(chat))
    }

    // --- messages ---
    if (path === '/messages/store' && method === 'POST') {
      const b = parsed()
      const chat = chats.get(b.chat_id)
      if (!chat || chat.owner !== user) return notFound()
      for (const fileId of b.file_ids ?? []) {
        const file = files.get(fileId)
        if (!file || file.owner !== user) return json({ detail: `File not found: ${fileId}` }, 404)
      }
      const id = b.client_id ?? nextId('msg')
      messages.set(id, {
        id, chat_id: chat.id, sender: b.sender, model: b.model ?? null, encrypted_content: b.encrypted_content, iv: b.iv,
        enc_version: b.enc_version ?? 2,
        parent_message_id: b.parent_message_id ?? null, timestamp: b.timestamp ?? new Date().toISOString(), file_ids: b.file_ids ?? [],
      })
      if (!b.is_reroll) chat.active = id
      return json({ id, status: 'stored', parent_message_id: b.parent_message_id ?? null, active_message_id: chat.active })
    }
    m = /^\/messages\/chat\/([^/]+)\/tree\/metadata$/.exec(path)
    if (m) {
      const chat = chats.get(m[1])
      if (!chat || chat.owner !== user) return notFound()
      const rows = [...messages.values()].filter((msg) => msg.chat_id === chat.id)
      return json({
        chat_id: chat.id, active_message_id: chat.active, total_messages: rows.length,
        messages: rows.map((msg) => ({ id: msg.id, parent_id: msg.parent_message_id, sender: msg.sender, model: msg.model, timestamp: msg.timestamp, content_length: msg.encrypted_content.length })),
      })
    }
    if (path === '/messages/content/batch' && method === 'POST') {
      const ids: string[] = parsed().ids
      return json({
        messages: ids.map((id) => messages.get(id)).filter((msg): msg is FakeMessage => !!msg && chats.get(msg.chat_id)?.owner === user)
          .map((msg) => ({ id: msg.id, encrypted_content: msg.encrypted_content, iv: msg.iv, salt: '', enc_version: msg.enc_version })),
      })
    }
    if (path === '/messages/batch/reencrypt' && method === 'POST') {
      const b = parsed()
      const chat = chats.get(b.chat_id)
      if (!chat || chat.owner !== user) return notFound()
      const items = b.messages as Array<{ id: string; encrypted_content: string; iv: string; enc_version: number }>
      if (items.length > 500) return json({ detail: 'too many' }, 422)
      if (items.some((item) => messages.get(item.id)?.chat_id !== chat.id)) return json({ detail: 'Message not found in this chat' }, 404)
      for (const item of items) Object.assign(messages.get(item.id)!, { encrypted_content: item.encrypted_content, iv: item.iv, enc_version: item.enc_version })
      return json({ updated: items.length })
    }
    m = /^\/messages\/([^/]+)\/activate-reroll$/.exec(path)
    if (m && method === 'POST') {
      const msg = messages.get(m[1])
      if (!msg) return notFound()
      chats.get(msg.chat_id)!.active = msg.id
      return json({ status: 'success', activated_id: msg.id, active_message_id: msg.id })
    }

    // --- files ---
    if (path === '/files' && method === 'POST') {
      const b = parsed()
      const id = nextId('file')
      files.set(id, { id, owner: user, purpose: b.purpose, size: b.size, thumbnail_of: b.thumbnail_of ?? null })
      return json({ file_id: id, upload: { method: 'PUT', url: `/api/chat/files/${id}/blob`, headers: { 'Content-Type': 'application/octet-stream' }, auth: true } })
    }
    m = /^\/files\/([^/]+)\/blob$/.exec(path)
    if (m) {
      const file = files.get(m[1])
      if (!file || file.owner !== user) return notFound()
      if (method === 'PUT') {
        file.blob = new Uint8Array(init!.body as Uint8Array)
        return new Response(null, { status: 204 })
      }
      return new Response(file.blob as BodyInit, { status: 200 })
    }
    m = /^\/files\/([^/]+)\/complete$/.exec(path)
    if (m && method === 'POST') {
      const file = files.get(m[1])
      if (!file || file.owner !== user) return notFound()
      file.completion = parsed()
      return json(fileRecord(file))
    }
    m = /^\/files\/([^/]+)$/.exec(path)
    if (m) {
      const file = files.get(m[1])
      if (!file || file.owner !== user || (method !== 'DELETE' && !file.completion)) return notFound()
      if (method === 'DELETE') {
        files.delete(file.id)
        for (const f of [...files.values()]) if (f.thumbnail_of === file.id) files.delete(f.id)
        return json({ deleted_file_ids: [file.id] })
      }
      return json(fileRecord(file))
    }

    // --- shares ---
    if (path === '/shares' && method === 'POST') {
      const b = parsed()
      const chat = chats.get(b.chat_id)
      if (!chat || chat.owner !== user) return notFound()
      if (b.id !== undefined && !/^[A-Za-z0-9_-]{22}$/.test(b.id)) return json({ detail: 'bad id' }, 422)
      if (b.id && shares.has(b.id)) return json({ detail: 'Share id taken' }, 409)
      const id = b.id ?? nextId('share')
      const share: FakeShare = { id, owner: user, chat_id: chat.id, body: b, file_ids: b.file_ids ?? [], revoked: false, created_at: new Date().toISOString() }
      shares.set(id, share)
      return json(shareItem(share))
    }
    if (path === '/shares' && method === 'GET') {
      const chatId = url.searchParams.get('chat_id')
      return json({ shares: [...shares.values()].filter((s) => s.owner === user && !s.revoked && (!chatId || s.chat_id === chatId)).reverse().map(shareItem) })
    }
    m = /^\/shares\/([^/]+)$/.exec(path)
    if (m && method === 'DELETE') {
      const share = shares.get(m[1])
      if (!share || share.owner !== user || share.revoked) return json({ detail: 'Share not found' }, 404)
      share.revoked = true
      return json({ id: share.id, revoked: true, deleted_file_ids: [] })
    }

    return json({ detail: `unexpected ${method} ${path}` }, 500)
  })

  function shareItem(share: FakeShare) {
    const chat = chats.get(share.chat_id)
    return {
      id: share.id, chat_id: share.chat_id, scope: share.body.scope, created_at: share.created_at,
      expires_at: share.body.expires_at ?? null, file_count: share.file_ids.length, size: 0,
      owner_key_encrypted: share.body.owner_key_encrypted ?? null, owner_key_iv: share.body.owner_key_iv ?? null,
      chat_title_encrypted: chat?.title_encrypted ?? null, chat_title_iv: chat?.title_iv ?? null, chat_title_enc_version: chat?.title_enc_version ?? null,
    }
  }

  vi.stubGlobal('fetch', fetchMock)
  return {
    chats, messages, files, shares, requests, fetchMock,
    /** This browser's session cookie (one of `sessions`' keys). */
    signIn(session: string) { cookie = session },
    /** The cookie is gone (signed out, or the browser's storage cleared). */
    signOut() { cookie = null },
  }
}

export type FakeShareBackend = ReturnType<typeof installFakeShareBackend>
