/**
 * Incognito chats: a chat that is never stored. Its messages, attachments, generated images, settings and summary
 * live in this page's memory only. A reload, a closed tab, a new chat or turning incognito off ends it, and it can't
 * be opened again.
 *
 * Model calls run as for any chat (end to end encrypted to TEE models, `/messages/send` for the others, which then
 * names no chat), and are billed the same way.
 */

import type { FileMetadata } from './file-crypto'
import type { Chat, ChatModelSettings } from './types'

/** Every incognito chat id starts with this; no stored chat's id does (those are UUIDs). */
export const INCOGNITO_CHAT_PREFIX = 'incognito-'
/** Every file of an incognito chat (attachment, generated image, thumbnail) has an id with this prefix. */
export const INCOGNITO_FILE_PREFIX = 'incognito-file-'
/** The composer's draft key while incognito is on: its text and files are never written to this browser's storage. */
export const INCOGNITO_DRAFT_KEY = 'incognito'

export function isIncognitoChatId(chatId: string | null | undefined): boolean {
  return typeof chatId === 'string' && chatId.startsWith(INCOGNITO_CHAT_PREFIX)
}

export function isIncognitoFileId(fileId: string | null | undefined): boolean {
  return typeof fileId === 'string' && fileId.startsWith(INCOGNITO_FILE_PREFIX)
}

const CONTEXT_SETTING_KEYS = [
  'context_max_tokens',
  'context_trim_strategy',
  'context_trim_target_percent',
  'context_trim_message_count',
  'context_summarize_percent',
  'context_summarize_message_count',
  'context_summarize_every_n_messages',
  'context_summary_model',
  'context_summary_temperature',
  'context_summary_refresh_strategy',
] as const satisfies ReadonlyArray<keyof ChatModelSettings>

/**
 * The context settings `/messages/send` applies to an incognito chat (a stored chat's are read from its row): the
 * set ones of its model settings.
 */
export function incognitoContextSettings(settings: ChatModelSettings | null | undefined): ChatModelSettings {
  const out: Record<string, unknown> = {}
  for (const key of CONTEXT_SETTING_KEYS) {
    const value = settings?.[key]
    if (value !== null && value !== undefined) out[key] = value
  }
  return out as ChatModelSettings
}

/** A new incognito chat with these model settings (the new-chat screen's). */
export function newIncognitoChat(modelSettings: ChatModelSettings | null): Chat {
  const now = new Date().toISOString()
  return {
    id: `${INCOGNITO_CHAT_PREFIX}${crypto.randomUUID()}`,
    title: null,
    model_settings: modelSettings,
    created_at: now,
    updated_at: now,
    last_activity: now,
    system_prompt: null,
  }
}

// ---------------------------------------------------------------------------
// Files kept in memory instead of uploaded
// ---------------------------------------------------------------------------

const files = new Map<string, { bytes: Uint8Array; metadata: FileMetadata }>()
const forgetters = new Set<(fileId: string) => void>()

/** `forget` runs for each file dropped, so the caches that hold its plaintext drop it too. */
export function onIncognitoFileDropped(forget: (fileId: string) => void): () => void {
  forgetters.add(forget)
  return () => forgetters.delete(forget)
}

/** Keep a file of an incognito chat in memory; resolves its id. */
export function keepIncognitoFile(bytes: Uint8Array, metadata: FileMetadata): string {
  const fileId = `${INCOGNITO_FILE_PREFIX}${crypto.randomUUID()}`
  files.set(fileId, { bytes, metadata })
  return fileId
}

/** A kept file, or undefined once the incognito chat that had it ended. */
export function getIncognitoFile(fileId: string): { bytes: Uint8Array; metadata: FileMetadata } | undefined {
  return files.get(fileId)
}

/** Drop a kept file and its thumbnail. */
export function dropIncognitoFile(fileId: string): void {
  const thumbnailId = files.get(fileId)?.metadata.thumbnail_id
  files.delete(fileId)
  for (const forget of forgetters) forget(fileId)
  if (thumbnailId && thumbnailId !== fileId) dropIncognitoFile(thumbnailId)
}

/** Drop every kept file. */
export function dropAllIncognitoFiles(): void {
  for (const fileId of [...files.keys()]) dropIncognitoFile(fileId)
}
