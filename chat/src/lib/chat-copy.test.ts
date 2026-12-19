/**
 * Fork and duplicate: the server copies rows with their ciphertext
 * as-is (still bound to the source chat), and the browser rebinds every
 * copy to the new chat with POST /messages/batch/reencrypt, plus the
 * title, system prompt and cached summary. Real WebCrypto against the
 * in-memory fake backend.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { copyChat, sourceIdsFor } from './chat-copy'
import { Aad, EncryptionService } from './encryption'
import { installFakeShareBackend, type FakeShareBackend } from './testing/fake-share-backend'
import { encryptMessageContent, encryptText } from './utils/encryptionHelper'

const CREDS = { userId: 'owner' }
const MARK = { title: 'PT-TITLE-1', prompt: 'PT-PROMPT-2', summary: 'PT-SUMMARY-3', u1: 'PT-U1-4', a1: 'PT-A1-5', a1b: 'PT-A1B-6', u2: 'PT-U2-7' }
let backend: FakeShareBackend

beforeEach(async () => {
  backend = installFakeShareBackend({ 'token-owner': 'owner' })
  backend.signIn('token-owner')
  EncryptionService.cacheDek('owner', await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
})

afterEach(() => {
  vi.unstubAllGlobals()
  EncryptionService.clearCachedDek()
})

async function store(chatId: string, sender: 'user' | 'assistant', text: string, parent: string | null) {
  const clientId = crypto.randomUUID()
  const encrypted = await encryptMessageContent(text, undefined, CREDS, { chatId, messageId: clientId })
  await api.storeMessage({ chatId, sender, client_id: clientId, ...(parent ? { parent_message_id: parent } : {}), ...encrypted })
  return clientId
}

/** u1 → a1 → u2, plus a1b (a second version of a1); titled, with a system prompt and a summary of u1+a1. */
async function sourceChat() {
  const chat = await api.createChat({})
  const u1 = await store(chat.id, 'user', MARK.u1, null)
  const a1 = await store(chat.id, 'assistant', MARK.a1, u1)
  const a1b = await store(chat.id, 'assistant', MARK.a1b, u1)
  await api.activateReroll(a1)
  const u2 = await store(chat.id, 'user', MARK.u2, a1)
  const title = await encryptText(MARK.title, CREDS, Aad.title(chat.id))
  await api.updateChatTitle(chat.id, { title_encrypted: title.encryptedContent, title_iv: title.iv, title_enc_version: 3 })
  const prompt = await encryptText(MARK.prompt, CREDS, Aad.systemPrompt(chat.id))
  await api.updateChatSystemPrompt(chat.id, { system_prompt_encrypted: prompt.encryptedContent, system_prompt_iv: prompt.iv, system_prompt_enc_version: 3 })
  const summary = await encryptText(MARK.summary, CREDS, Aad.summary(chat.id))
  await api.updateChatCachedSummary(chat.id, { encrypted_content: summary.encryptedContent, iv: summary.iv, salt: '', message_ids: [u1, a1], enc_version: 3, invalidate_snapshot: false })
  return { chatId: chat.id, u1, a1, a1b, u2 }
}

const decrypt = (row: { encrypted_content: string; iv: string; enc_version: number }, ctx: ReturnType<typeof Aad.title>) =>
  EncryptionService.decryptMessage({ encryptedContent: row.encrypted_content, iv: row.iv, enc_version: row.enc_version }, 'owner', ctx)

describe('copyChat', () => {
  it('duplicates through the server, then rebinds every message to the new chat', async () => {
    const src = await sourceChat()
    const sourceRows = new Map([...backend.messages.values()].filter((m) => m.chat_id === src.chatId).map((m) => [m.id, { ...m }]))
    const before = backend.requests.length

    const { chat, messageIdMap } = await copyChat({ sourceChatId: src.chatId, scope: { kind: 'duplicate' }, creds: CREDS })

    const requests = backend.requests.slice(before)
    expect(requests.some((r) => r.method === 'POST' && r.path === `/chats/${src.chatId}/duplicate`)).toBe(true)
    // Nothing plaintext went up.
    for (const r of requests) for (const marker of Object.values(MARK)) expect(r.body).not.toContain(marker)

    const copies = [...backend.messages.values()].filter((m) => m.chat_id === chat.id)
    expect(copies).toHaveLength(4)
    expect(messageIdMap.size).toBe(4)
    for (const [sourceId, copyId] of messageIdMap) {
      const copy = backend.messages.get(copyId)!
      const source = sourceRows.get(sourceId)!
      // Rebound: new ciphertext, bound to the copy, not to the source any more.
      expect(copy.encrypted_content).not.toBe(source.encrypted_content)
      expect(copy.enc_version).toBe(3)
      const text = await decrypt(copy, Aad.message(chat.id, copyId))
      expect(text).toBe(await decrypt(source, Aad.message(src.chatId, sourceId)))
      await expect(decrypt(copy, Aad.message(src.chatId, sourceId))).rejects.toBeDefined()
      // Not an edit.
      expect(copy.is_edited).toBeFalsy()
    }
    // The tree and the active branch are the server's copy.
    expect(backend.messages.get(messageIdMap.get(src.a1b)!)!.parent_message_id).toBe(messageIdMap.get(src.u1))
    expect(chat.active_message_id).toBe(messageIdMap.get(src.u2))

    // Title, system prompt and summary rebound too.
    const row = backend.chats.get(chat.id)!
    expect(await decrypt({ encrypted_content: row.title_encrypted!, iv: row.title_iv!, enc_version: 3 }, Aad.title(chat.id))).toBe(MARK.title)
    expect(await decrypt({ encrypted_content: row.system_prompt_encrypted!, iv: row.system_prompt_iv!, enc_version: 3 }, Aad.systemPrompt(chat.id))).toBe(MARK.prompt)
    expect(await decrypt({ encrypted_content: row.cached_summary_encrypted!, iv: row.cached_summary_iv!, enc_version: 3 }, Aad.summary(chat.id))).toBe(MARK.summary)
    expect(row.cached_summary_message_ids).toEqual([messageIdMap.get(src.u1), messageIdMap.get(src.a1)])
    const summaryPatch = requests.find((r) => r.method === 'PATCH' && r.path === `/chats/${chat.id}/cached-summary`)!
    expect(JSON.parse(summaryPatch.body).invalidate_snapshot).toBe(false)
  })

  it('forks the path to a message and rebinds it', async () => {
    const src = await sourceChat()
    const { chat, messageIdMap } = await copyChat({ sourceChatId: src.chatId, scope: { kind: 'fork', messageId: src.a1 }, creds: CREDS })
    const copies = [...backend.messages.values()].filter((m) => m.chat_id === chat.id)
    expect(copies).toHaveLength(2)
    expect([...messageIdMap.keys()].sort()).toEqual([src.u1, src.a1].sort())
    expect(chat.parent_chat_id).toBe(src.chatId)
    for (const copy of copies) await expect(decrypt(copy, Aad.message(chat.id, copy.id))).resolves.toBeTruthy()
    // The summary covered u1+a1, both copied: kept and rebound.
    const row = backend.chats.get(chat.id)!
    expect(await decrypt({ encrypted_content: row.cached_summary_encrypted!, iv: row.cached_summary_iv!, enc_version: 3 }, Aad.summary(chat.id))).toBe(MARK.summary)
  })

  it('sends at most 500 messages per reencrypt call', async () => {
    const chat = await api.createChat({})
    let parent: string | null = null
    for (let i = 0; i < 520; i += 1) parent = await store(chat.id, i % 2 ? 'assistant' : 'user', `m${i}`, parent)
    const before = backend.requests.length
    await copyChat({ sourceChatId: chat.id, scope: { kind: 'duplicate' }, creds: CREDS })
    const calls = backend.requests.slice(before).filter((r) => r.path === '/messages/batch/reencrypt')
    expect(calls.map((r) => JSON.parse(r.body).messages.length)).toEqual([500, 20])
  }, 30_000)

  it('deletes the copy when the rebind fails, so no undecryptable chat is left', async () => {
    const src = await sourceChat()
    const realFetch = backend.fetchMock.getMockImplementation()!
    backend.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/messages/batch/reencrypt')) return new Response(JSON.stringify({ detail: 'boom' }), { status: 500 })
      return realFetch(input, init)
    })
    await expect(copyChat({ sourceChatId: src.chatId, scope: { kind: 'duplicate' }, creds: CREDS })).rejects.toThrow('boom')
    expect([...backend.chats.keys()]).toEqual([src.chatId])
  })

  it('refuses a copy row it cannot pair with a source row (the server altered it)', async () => {
    const src = await sourceChat()
    const realFetch = backend.fetchMock.getMockImplementation()!
    backend.fetchMock.mockImplementation(async (input, init) => {
      const response = await realFetch(input, init)
      if (String(input).endsWith(`/chats/${src.chatId}/duplicate`)) {
        const copy = [...backend.messages.values()].find((m) => m.chat_id !== src.chatId)!
        copy.iv = btoa('tampered-iv!')
      }
      return response
    })
    await expect(copyChat({ sourceChatId: src.chatId, scope: { kind: 'duplicate' }, creds: CREDS })).rejects.toMatchObject({ name: 'ChatCopyError' })
    expect([...backend.chats.keys()]).toEqual([src.chatId])
  })
})

describe('sourceIdsFor', () => {
  const nodes = [{ id: 'r', parent_id: null }, { id: 'a', parent_id: 'r' }, { id: 'b', parent_id: 'r' }, { id: 'c', parent_id: 'a' }]
  it('is the root → message path for a fork and everything for a duplicate', () => {
    expect(sourceIdsFor(nodes, { kind: 'fork', messageId: 'c' })).toEqual(['r', 'a', 'c'])
    expect(sourceIdsFor(nodes, { kind: 'duplicate' })).toEqual(['r', 'a', 'b', 'c'])
  })
})
