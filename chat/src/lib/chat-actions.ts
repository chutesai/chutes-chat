/**
 * Chat-level actions: create, open, rename, delete, the per-chat system
 * prompt, and the cached summary edits. Every user-content field is
 * encrypted here before it reaches the API (`enc_version: 3`, bound to the
 * chat id: lib/encryption.ts `Aad`). An incognito chat (lib/incognito.ts)
 * gets no title, and its system prompt and summary edits stay in memory.
 */

import * as api from '@/lib/api'
import { Aad, ENC_VERSION } from '@/lib/encryption'
import { stripReasoningForHistory } from '@/lib/message-history'
import { isIncognitoChatId } from '@/lib/incognito'
import { emitChatDeleted } from '@/lib/search/search-events'
import type { Chat, ChatModelSettings } from '@/lib/types'
import { decryptOptional, encryptText, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { clearDeletedCachedSummary, cachedSummaryWipeGuard } from '@/lib/stores/cachedSummaryState'
import { decryptChatTitle, mapChatResponse, useChatListStore } from '@/lib/stores/chatListStore'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { saveCachedSummary } from '@/lib/stores/messageOperations'

/** Longest title stored (characters). */
export const MAX_TITLE_LENGTH = 120

/** `POST /chats/`: an empty, untitled chat with these model settings. */
export async function createChat(modelSettings: ChatModelSettings | null): Promise<Chat> {
  const row = await api.createChat({ model_settings: modelSettings })
  const chat = { ...mapChatResponse(row, null), system_prompt: null, lastMessage: 'No messages yet' }
  useChatListStore.getState().addChat(chat)
  return chat
}

/** `GET /chats/{id}` with the title and system prompt decrypted. */
export async function fetchChat(chatId: string, creds: EncryptionCredentials): Promise<Chat> {
  const row = await api.getChat(chatId)
  const [title, systemPrompt] = await Promise.all([
    decryptChatTitle(row, creds),
    decryptOptional(row.system_prompt_encrypted, row.system_prompt_iv, row.system_prompt_enc_version, creds, Aad.systemPrompt(row.id)),
  ])
  return { ...mapChatResponse(row, title), system_prompt: systemPrompt }
}

function applyChatUpdate(chatId: string, updates: Partial<Chat>) {
  useChatListStore.getState().updateChat(chatId, updates)
  const graph = useMessageGraphStore.getState()
  if (graph.currentChat?.id === chatId) graph.updateCurrentChat(updates)
}

/** Encrypt and save a chat title; a blank title clears it. */
export async function renameChat(chatId: string, title: string, creds: EncryptionCredentials): Promise<void> {
  const trimmed = title.trim().slice(0, MAX_TITLE_LENGTH)
  if (!trimmed) {
    await api.updateChatTitle(chatId, { title_encrypted: null, title_iv: null, title_enc_version: ENC_VERSION })
    applyChatUpdate(chatId, { title: null, title_encrypted: null, title_iv: null })
    return
  }
  const encrypted = await encryptText(trimmed, creds, Aad.title(chatId))
  await api.updateChatTitle(chatId, {
    title_encrypted: encrypted.encryptedContent,
    title_iv: encrypted.iv,
    title_enc_version: ENC_VERSION,
  })
  applyChatUpdate(chatId, {
    title: trimmed,
    title_encrypted: encrypted.encryptedContent,
    title_iv: encrypted.iv,
    title_enc_version: ENC_VERSION,
  })
}

/**
 * A title from the first user message (the first 60 characters): set as
 * soon as the first message is stored, and kept when a generated title
 * can't be had. Encrypted like any title; best effort.
 */
export function titleFromMessage(content: string): string | null {
  const line = content.replace(/\s+/g, ' ').trim()
  if (!line) return null
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line
}

// Chats whose current title is the first-message fallback this tab set:
// only those (or untitled ones) get a generated title, so a rename always wins.
const fallbackTitles = new Map<string, string>()

function currentChatRow(chatId: string): Chat | null {
  const listed = useChatListStore.getState().findChat(chatId)
  if (listed) return listed
  const open = useMessageGraphStore.getState().currentChat
  return open?.id === chatId ? open : null
}

export async function autoTitleChat(chatId: string, firstMessage: string, creds: EncryptionCredentials): Promise<void> {
  if (isIncognitoChatId(chatId)) return
  const chat = currentChatRow(chatId)
  if (!chat || chat.title || chat.title_encrypted) return
  const title = titleFromMessage(firstMessage)
  if (!title) return
  try {
    await renameChat(chatId, title, creds)
    fallbackTitles.set(chatId, title)
  } catch (err) {
    console.warn('Failed to set the chat title:', err)
  }
}

export const TITLE_INPUT_USER_CHARS = 1500
export const TITLE_INPUT_REPLY_CHARS = 500

/** `/titles/generate` input: the first user message (≤ 1,500 chars) + the first reply (≤ 500, no reasoning). */
export function titleGenerationInput(userText: string, replyText: string): string {
  const user = userText.trim().slice(0, TITLE_INPUT_USER_CHARS)
  const reply = stripReasoningForHistory(replyText).trim().slice(0, TITLE_INPUT_REPLY_CHARS)
  return reply ? `${user}\n\n${reply}` : user
}

/** A generated title, tidied: one line, no wrapping quotes or trailing period, ≤ 80 characters. */
export function cleanGeneratedTitle(raw: string): string | null {
  let title = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/\s+/g, ' ').trim()
  title = title.replace(/^(title|chat title)\s*:\s*/i, '')
  title = title.replace(/^["'“”‘’`*]+|["'“”‘’`*]+$/g, '').replace(/[.。]+$/, '').trim()
  if (!title) return null
  return title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title
}

/**
 * After the first assistant reply in an untitled chat: ask `/titles/generate`
 * (billed to the user, nothing stored server-side), encrypt the result and
 * PATCH it. Leaves the first-message title in place on any failure, and
 * never overwrites a title the user chose. Resolves whether it renamed.
 */
export async function generateChatTitle(
  chatId: string,
  firstUserText: string,
  firstReplyText: string,
  creds: EncryptionCredentials,
): Promise<boolean> {
  // No model call ever reads an incognito chat to title it.
  if (isIncognitoChatId(chatId)) return false
  const replaceable = () => {
    const chat = currentChatRow(chatId)
    if (!chat) return false
    return !chat.title || chat.title === fallbackTitles.get(chatId)
  }
  const input = titleGenerationInput(firstUserText, firstReplyText)
  if (!input || !replaceable()) return false
  try {
    const title = cleanGeneratedTitle(await api.generateTitle(input))
    if (!title || !replaceable()) return false
    await renameChat(chatId, title, creds)
    fallbackTitles.delete(chatId)
    return true
  } catch (err) {
    console.warn('Title generation failed; keeping the first-message title:', err)
    return false
  }
}

export async function deleteChat(chatId: string): Promise<void> {
  await api.deleteChat(chatId)
  useChatListStore.getState().removeChat(chatId)
  emitChatDeleted(chatId)
}

/** Encrypt and save the chat's system prompt (`PUT /chats/{id}/system-prompt`); blank clears it. */
export async function saveChatSystemPrompt(chatId: string, text: string, creds: EncryptionCredentials): Promise<void> {
  const trimmed = text.trim()
  if (isIncognitoChatId(chatId)) {
    applyChatUpdate(chatId, { system_prompt: trimmed || null })
    return
  }
  if (!trimmed) {
    await api.updateChatSystemPrompt(chatId, null)
    applyChatUpdate(chatId, { system_prompt: null, system_prompt_encrypted: null, system_prompt_iv: null, system_prompt_enc_version: null })
    return
  }
  const encrypted = await encryptText(trimmed, creds, Aad.systemPrompt(chatId))
  await api.updateChatSystemPrompt(chatId, {
    system_prompt_encrypted: encrypted.encryptedContent,
    system_prompt_iv: encrypted.iv,
    system_prompt_enc_version: ENC_VERSION,
  })
  applyChatUpdate(chatId, {
    system_prompt: trimmed,
    system_prompt_encrypted: encrypted.encryptedContent,
    system_prompt_iv: encrypted.iv,
    system_prompt_enc_version: ENC_VERSION,
  })
}

/**
 * Save a hand-edited summary: encrypted, with `invalidate_snapshot` so the
 * server drops the stale plaintext stats snapshot. Keeps the covered ids.
 */
export async function editCachedSummary(chatId: string, text: string): Promise<boolean> {
  const graph = useMessageGraphStore.getState()
  const current = graph.context.cachedSummary
  const messageIds = current?.message_ids ?? graph.currentChat?.cached_summary_message_ids ?? []
  const trimmed = text.trim()
  if (!trimmed || messageIds.length === 0) return false
  const summary = { text: trimmed, message_ids: messageIds }
  const saved = await saveCachedSummary(chatId, summary, cachedSummaryWipeGuard(chatId), { invalidateSnapshot: true })
  if (saved && useMessageGraphStore.getState().chatId === chatId) {
    useMessageGraphStore.getState().setContext({ cachedSummary: summary })
  }
  return saved
}

/** `DELETE /chats/{id}/cached-summary` and drop the local copy. */
export async function deleteCachedSummary(chatId: string): Promise<void> {
  if (!isIncognitoChatId(chatId)) await api.deleteChatCachedSummary(chatId)
  clearDeletedCachedSummary(chatId)
}
