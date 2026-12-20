/**
 * Incognito chats are kept in this page's memory only: their ids say so, their files never leave the page, and the
 * calls that store, copy, share or read back chats and files refuse them before any request is made.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { auth } from './auth'
import { resolveAttachmentText, rememberAttachmentContent } from './attachments'
import { decryptStoredFile, getDecryptedFileUrl, getFileMetadata, peekDecryptedFileUrl } from './file-decryption'
import { uploadEncryptedFile } from './file-upload'
import {
  dropAllIncognitoFiles,
  getIncognitoFile,
  incognitoContextSettings,
  INCOGNITO_CHAT_PREFIX,
  isIncognitoChatId,
  isIncognitoFileId,
  newIncognitoChat,
} from './incognito'
import { discardIncognitoData } from './incognito-cleanup'

const CREDS = { userId: 'user-1' }
let calls: Array<{ url: string; init: RequestInit }>

beforeEach(() => {
  calls = []
  auth.setCsrfToken('csrf-1')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    if (url.endsWith('/messages/send')) {
      const frames = [{ type: 'start', generation_id: 'g' }, { type: 'done', full_response: 'reply', finish_reason: 'stop' }]
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})

afterEach(() => {
  dropAllIncognitoFiles()
  vi.unstubAllGlobals()
})

describe('incognito ids', () => {
  it('a new incognito chat has an incognito id, no title and the settings it started with', () => {
    const chat = newIncognitoChat({ model: 'm', context_max_tokens: 2048 })
    expect(chat.id.startsWith(INCOGNITO_CHAT_PREFIX)).toBe(true)
    expect(isIncognitoChatId(chat.id)).toBe(true)
    expect(chat.title).toBeNull()
    expect(chat.model_settings).toEqual({ model: 'm', context_max_tokens: 2048 })
    expect(newIncognitoChat(null).id).not.toBe(chat.id)
  })

  it('stored chats and files are not incognito', () => {
    expect(isIncognitoChatId('0b4e7a52-8d1f-4c43-9f0e-3a7c1d2b5e60')).toBe(false)
    expect(isIncognitoChatId(null)).toBe(false)
    expect(isIncognitoFileId('0b4e7a52-8d1f-4c43-9f0e-3a7c1d2b5e60')).toBe(false)
    expect(isIncognitoFileId('local:abc')).toBe(false)
  })

  it('a send carries only the set context settings', () => {
    expect(incognitoContextSettings({
      model: 'm', temperature: 0.4, context_trim_strategy: 'summarize', context_max_tokens: 4096, context_summary_model: null,
    })).toEqual({ context_trim_strategy: 'summarize', context_max_tokens: 4096 })
    expect(incognitoContextSettings(null)).toEqual({})
  })
})

describe('incognito files', () => {
  it('are kept in memory, read back from there, and deleted from there, with no request', async () => {
    const bytes = new TextEncoder().encode('hello')
    const kept = await uploadEncryptedFile({
      bytes,
      metadata: { name: 'notes.txt', mime: 'text/plain', kind: 'text' },
      purpose: 'attachment',
      creds: CREDS,
      incognito: true,
    })
    expect(isIncognitoFileId(kept.file_id)).toBe(true)
    expect(kept.metadata).toMatchObject({ name: 'notes.txt', size: 5 })
    expect(kept.metadata.sha256).toMatch(/^[0-9a-f]{64}$/)

    const read = await decryptStoredFile(kept.file_id, CREDS)
    expect(new TextDecoder().decode(read.bytes)).toBe('hello')
    expect((await getFileMetadata(kept.file_id, CREDS)).name).toBe('notes.txt')
    expect((await getDecryptedFileUrl(kept.file_id, CREDS)).url).toMatch(/^blob:/)

    await api.deleteFile(kept.file_id)
    expect(getIncognitoFile(kept.file_id)).toBeUndefined()
    await expect(decryptStoredFile(kept.file_id, CREDS)).rejects.toBeInstanceOf(api.FileNotFoundError)
    expect(calls).toEqual([])
  })

  it('a thumbnail is kept beside its file', async () => {
    const kept = await uploadEncryptedFile({
      bytes: new Uint8Array([1, 2, 3]),
      metadata: { name: 'image.png', mime: 'image/png', kind: 'image' },
      purpose: 'generated',
      thumbnail: { bytes: new Uint8Array([9]), width: 1, height: 1 },
      creds: CREDS,
      incognito: true,
    })
    expect(isIncognitoFileId(kept.thumbnail_id)).toBe(true)
    expect(getIncognitoFile(kept.thumbnail_id!)?.bytes).toEqual(new Uint8Array([9]))
    await api.deleteFile(kept.file_id)
    expect(getIncognitoFile(kept.thumbnail_id!)).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('deleting a kept file also drops its decrypted copy and what it sends to the model', async () => {
    const kept = await uploadEncryptedFile({
      bytes: new TextEncoder().encode('secret notes'),
      metadata: { name: 'notes.txt', mime: 'text/plain', kind: 'text' },
      purpose: 'attachment',
      creds: CREDS,
      incognito: true,
    })
    rememberAttachmentContent(kept.file_id, { text: 'secret notes', truncated: false })
    expect(peekDecryptedFileUrl(kept.file_id)).toMatch(/^blob:/)
    await api.deleteFile(kept.file_id)
    expect(peekDecryptedFileUrl(kept.file_id)).toBeUndefined()
    expect(await resolveAttachmentText({ file_id: kept.file_id, name: 'notes.txt', mime: 'text/plain', size: 12, kind: 'text' }, CREDS)).toBeNull()
    expect(calls).toEqual([])
  })

  it('ending incognito drops every kept file', async () => {
    const kept = await uploadEncryptedFile({
      bytes: new Uint8Array([1]),
      metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' },
      purpose: 'attachment',
      creds: CREDS,
      incognito: true,
    })
    discardIncognitoData()
    expect(getIncognitoFile(kept.file_id)).toBeUndefined()
    await expect(decryptStoredFile(kept.file_id, CREDS)).rejects.toBeInstanceOf(api.FileNotFoundError)
  })
})

describe('storage calls refuse incognito ids before any request', () => {
  const chatId = newIncognitoChat(null).id
  const ciphertext = { encryptedContent: 'ct', iv: 'iv', salt: '', enc_version: 3 }
  const refused: Array<[string, () => Promise<unknown>]> = [
    ['storeMessage', () => api.storeMessage({ chatId, sender: 'user', client_id: 'm1', ...ciphertext })],
    ['storeMessage with an incognito file', () => api.storeMessage({ chatId: 'stored-chat', sender: 'user', client_id: 'm1', file_ids: ['incognito-file-1'], ...ciphertext })],
    ['getChat', () => api.getChat(chatId)],
    ['updateChatTitle', () => api.updateChatTitle(chatId, { title_encrypted: null, title_iv: null, title_enc_version: 3 })],
    ['updateChatSystemPrompt', () => api.updateChatSystemPrompt(chatId, null)],
    ['updateChatModelSettings', () => api.updateChatModelSettings(chatId, { model: 'm' })],
    ['deleteChatModelSettings', () => api.deleteChatModelSettings(chatId)],
    ['updateChatCachedSummary', () => api.updateChatCachedSummary(chatId, { encrypted_content: 'ct', iv: 'iv', salt: '', message_ids: [], enc_version: 3, invalidate_snapshot: false })],
    ['deleteChatCachedSummary', () => api.deleteChatCachedSummary(chatId)],
    ['deleteChat', () => api.deleteChat(chatId)],
    ['duplicateChat', () => api.duplicateChat(chatId)],
    ['forkChat', () => api.forkChat(chatId, 'm1')],
    ['getEncryptedMessages', () => api.getEncryptedMessages(chatId)],
    ['getMessageTreeMetadata', () => api.getMessageTreeMetadata(chatId)],
    ['getChatMessageCount', () => api.getChatMessageCount(chatId)],
    ['deleteMessagesBatch', () => api.deleteMessagesBatch(chatId, ['m1'])],
    ['reencryptMessages', () => api.reencryptMessages(chatId, [])],
    ['createShare', () => api.createShare({ chat_id: chatId, scope: 'path', snapshot_encrypted: 'ct', snapshot_iv: 'iv', enc_version: 1, file_ids: [] })],
    ['listShares', () => api.listShares(chatId)],
    ['getFile', () => api.getFile('incognito-file-1')],
    ['summarizeChatNow (server path)', () => api.summarizeChatNow({ chatId, messageHistory: [] })],
  ]
  for (const [name, call] of refused) {
    it(name, async () => {
      await expect(call()).rejects.toMatchObject({ message: api.INCOGNITO_NOT_STORED_MESSAGE, status: 400 })
      expect(calls).toEqual([])
    })
  }
})

describe('/messages/send', () => {
  async function send(chatId: string, chatSettings?: Parameters<typeof api.sendMessage>[0]['chatSettings']) {
    const onDone = vi.fn()
    await api.sendMessage({
      chatId, message: 'hi', messageHistory: [], model: 'Mock/Alt-1', maxTokens: 64, chatSettings,
      onChunk: () => {}, onDone, onError: (error) => { throw new Error(error) },
    })
    expect(onDone).toHaveBeenCalledWith('reply', expect.anything())
    const sent = calls.find((call) => call.url.endsWith('/messages/send'))!
    return JSON.parse(String(sent.init.body)) as Record<string, unknown>
  }

  it('an incognito chat names no chat and carries its context settings', async () => {
    const body = await send(newIncognitoChat(null).id, { model: 'Mock/Alt-1', temperature: 0.3, context_max_tokens: 2048 })
    expect(body.incognito).toBe(true)
    expect('chat_id' in body).toBe(false)
    expect(body.model_settings).toEqual({ context_max_tokens: 2048 })
  })

  it('a stored chat names itself and sends no settings', async () => {
    const body = await send('stored-chat')
    expect(body.chat_id).toBe('stored-chat')
    expect('incognito' in body).toBe(false)
    expect('model_settings' in body).toBe(false)
  })
})
