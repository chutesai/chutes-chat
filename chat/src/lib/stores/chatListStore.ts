import { create } from 'zustand'
import * as api from '@/lib/api'
import type { Chat } from '@/lib/types'
import { plainTextPreview } from '@/lib/chat-preview'
import { getActivePath, type MessageNode } from '@/lib/utils/messageGraph'
import { Aad } from '@/lib/encryption'
import { decryptMessageContent, decryptOptional, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { describeExtras, type DecodedMessageContent } from '@/lib/message-payload'

/**
 * The chat list. No persist middleware: titles and previews are decrypted in
 * the browser and held in memory only.
 */

const PREVIEW_PLACEHOLDERS = new Set(['', 'Loading...', 'No messages yet', 'Unable to load preview'])

export function isMeaningfulChatPreview(preview: string | undefined): preview is string {
  return Boolean(preview && !PREVIEW_PLACEHOLDERS.has(preview.trim()))
}

/** A message's sidebar preview: plain text (lib/chat-preview.ts), or what it carries. */
function previewText(message: DecodedMessageContent): string | undefined {
  return plainTextPreview(message.content) || describeExtras(message)
}

/** The newest stored, non-empty message on the active path, as a preview. */
export function deriveFinalizedChatPreview(
  nodes: Map<string, MessageNode>,
  activeLeafId: string | null,
): string | undefined {
  if (!activeLeafId) return undefined
  const path = getActivePath(nodes, activeLeafId)
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const node = nodes.get(path[index])
    if (!node || node.status !== 'stored') continue
    const text = previewText(node.message)
    if (text) return text
  }
  return undefined
}

/** Map an API chat row (list or detail) to the frontend `Chat`, with its decrypted title. */
export function mapChatResponse(row: api.ChatListItem | api.ChatDetail, title: string | null = null): Chat {
  const detail = row as api.ChatDetail
  return {
    id: row.id,
    title,
    title_encrypted: row.title_encrypted ?? null,
    title_iv: row.title_iv ?? null,
    title_enc_version: row.title_enc_version ?? null,
    model_settings: row.model_settings ?? null,
    active_message_id: row.active_message_id ?? null,
    parent_chat_id: row.parent_chat_id ?? null,
    fork_message_id: row.fork_message_id ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    last_activity: row.last_activity ?? null,
    cached_summary_encrypted: detail.cached_summary_encrypted ?? undefined,
    cached_summary_iv: detail.cached_summary_iv ?? undefined,
    cached_summary_salt: detail.cached_summary_salt ?? undefined,
    cached_summary_message_ids: detail.cached_summary_message_ids ?? undefined,
    cached_summary_enc_version: detail.cached_summary_enc_version ?? undefined,
    last_context_stats: detail.last_context_stats ?? undefined,
    system_prompt_encrypted: detail.system_prompt_encrypted ?? undefined,
    system_prompt_iv: detail.system_prompt_iv ?? undefined,
    system_prompt_enc_version: detail.system_prompt_enc_version ?? undefined,
  }
}

/** Decrypt a chat row's title (null when untitled or undecryptable). */
export function decryptChatTitle(row: api.ChatListItem, creds: EncryptionCredentials): Promise<string | null> {
  return decryptOptional(row.title_encrypted, row.title_iv, row.title_enc_version, creds, Aad.title(row.id))
}

/** A display label for a chat whose title may be missing. */
export function chatDisplayTitle(chat: Pick<Chat, 'title'> | null | undefined): string {
  return chat?.title?.trim() || 'Untitled chat'
}

interface ChatListState {
  chats: Chat[]
  hasMore: boolean
  isLoading: boolean
  isLoadingMore: boolean
  error: string | null

  setChats: (chats: Chat[]) => void
  addChat: (chat: Chat) => void
  removeChat: (chatId: string) => void
  updateChat: (chatId: string, updates: Partial<Chat>) => void
  /** Move a chat to the top (newest activity first). */
  touchChat: (chatId: string) => void
  updateFinalizedPreview: (chatId: string, preview: string) => void
  clearPreview: (chatId: string) => void
  appendChats: (newChats: Chat[], hasMore: boolean) => void
  setLoading: (loading: boolean) => void
  setLoadingMore: (loading: boolean) => void
  setError: (error: string | null) => void
  findChat: (chatId: string) => Chat | undefined
  reset: () => void
}

const initialState = {
  chats: [] as Chat[],
  hasMore: true,
  isLoading: false,
  isLoadingMore: false,
  error: null as string | null,
}

export const useChatListStore = create<ChatListState>((set, get) => ({
  ...initialState,

  setChats: (chats) => set((state) => ({
    chats: chats.map((chat) => {
      const existing = state.chats.find((candidate) => candidate.id === chat.id)
      if (existing && isMeaningfulChatPreview(existing.lastMessage) && !isMeaningfulChatPreview(chat.lastMessage)) {
        return { ...chat, lastMessage: existing.lastMessage }
      }
      return chat
    }),
    isLoading: false,
    error: null,
  })),

  addChat: (chat) => set((state) => ({ chats: [chat, ...state.chats.filter((c) => c.id !== chat.id)] })),

  removeChat: (chatId) => set((state) => ({ chats: state.chats.filter((c) => c.id !== chatId) })),

  updateChat: (chatId, updates) => set((state) => ({
    chats: state.chats.map((chat) => {
      if (chat.id !== chatId) return chat
      if (
        updates.lastMessage !== undefined
        && isMeaningfulChatPreview(chat.lastMessage)
        && !isMeaningfulChatPreview(updates.lastMessage)
      ) {
        const { lastMessage: _ignored, ...safeUpdates } = updates
        return { ...chat, ...safeUpdates }
      }
      return { ...chat, ...updates }
    }),
  })),

  touchChat: (chatId) => set((state) => {
    const chat = state.chats.find((c) => c.id === chatId)
    if (!chat || state.chats[0]?.id === chatId) return state
    return { chats: [{ ...chat, last_activity: new Date().toISOString() }, ...state.chats.filter((c) => c.id !== chatId)] }
  }),

  updateFinalizedPreview: (chatId, preview) => {
    const normalized = preview.trim()
    if (!normalized) return
    set((state) => ({
      chats: state.chats.map((chat) => (chat.id === chatId ? { ...chat, lastMessage: normalized } : chat)),
    }))
  },

  clearPreview: (chatId) => set((state) => ({
    chats: state.chats.map((chat) => (chat.id === chatId ? { ...chat, lastMessage: 'No messages yet' } : chat)),
  })),

  appendChats: (newChats, hasMore) => set((state) => {
    const existingIds = new Set(state.chats.map((c) => c.id))
    return { chats: [...state.chats, ...newChats.filter((c) => !existingIds.has(c.id))], hasMore }
  }),

  setLoading: (isLoading) => set({ isLoading }),
  setLoadingMore: (isLoadingMore) => set({ isLoadingMore }),
  setError: (error) => set({ error, isLoading: false, isLoadingMore: false }),
  findChat: (chatId) => get().chats.find((c) => c.id === chatId),
  reset: () => set({ ...initialState }),
}))

export const CHAT_PAGE_SIZE = 50

/** A chat's preview line from its last message (decrypted here), or undefined. */
export async function loadChatPreview(chatId: string, creds: EncryptionCredentials): Promise<string | undefined> {
  try {
    const { messages } = await api.batchGetLastMessages([chatId])
    const last = messages[chatId]
    return last ? previewText(await decryptMessageContent(last, chatId, creds)) : undefined
  } catch {
    return undefined
  }
}

/**
 * Fetch one page of the chat list, decrypt titles and last-message
 * previews, and merge it into the store (`skip === 0` replaces the list).
 */
export async function loadChatListPage(creds: EncryptionCredentials, skip = 0): Promise<void> {
  const store = useChatListStore.getState()
  if (skip === 0) store.setLoading(true)
  else store.setLoadingMore(true)
  try {
    const rows = await api.getChats({ skip, limit: CHAT_PAGE_SIZE })
    const chats = await Promise.all(rows.map(async (row) => mapChatResponse(row, await decryptChatTitle(row, creds))))
    const previews = await api.batchGetLastMessages(chats.map((c) => c.id)).catch(() => ({ messages: {} as Record<string, api.BatchLastMessage | null> }))
    await Promise.all(chats.map(async (chat) => {
      const last = previews.messages[chat.id]
      if (!last) {
        chat.lastMessage = 'No messages yet'
        return
      }
      try {
        chat.lastMessage = previewText(await decryptMessageContent(last, chat.id, creds)) ?? 'No messages yet'
      } catch {
        chat.lastMessage = 'Unable to load preview'
      }
    }))
    const hasMore = rows.length >= CHAT_PAGE_SIZE
    if (skip === 0) {
      useChatListStore.getState().setChats(chats)
      useChatListStore.setState({ hasMore })
    } else {
      useChatListStore.getState().appendChats(chats, hasMore)
    }
  } catch (err) {
    useChatListStore.getState().setError(err instanceof Error ? err.message : 'Failed to load your chats')
  } finally {
    useChatListStore.setState({ isLoading: false, isLoadingMore: false })
  }
}
