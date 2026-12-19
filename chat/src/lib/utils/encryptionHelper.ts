/**
 * Decryption/encryption helpers for message rows and the chat's other
 * encrypted fields (title, system prompt, custom instructions, summaries).
 *
 * Every row is AES-GCM under the cached DEK, bound to its context
 * (enc_version 3, `Aad` in lib/encryption.ts): a message to
 * `<chat_id>/<message_id>`, a title, system prompt or summary to its
 * chat. A row the server moved elsewhere fails to decrypt.
 * `EncryptionService` refuses to run without a DEK and rejects other
 * versions. Plaintext stays in memory.
 *
 * Message rows hold the structured payload (lib/message-payload.ts):
 * `encryptMessageContent` encodes before encrypting and
 * `decryptMessageContent` decodes after decrypting; a plain-text row
 * decodes as text only.
 */

import { Aad, EncryptionService, type AadContext, type EncryptedPayload } from '@/lib/encryption'
import type { EncryptedMessageRow } from '@/lib/api'
import {
  decodeMessageContent,
  encodeMessagePayload,
  extrasOf,
  type DecodedMessageContent,
  type MessageExtras,
} from '@/lib/message-payload'
import type { Message } from '@/lib/types'

/** Who the cached DEK must belong to (the app user id). */
export interface EncryptionCredentials {
  userId: string
}

/** Decrypt one `{encrypted_content, iv, enc_version}` row, encrypted for `ctx`, to its raw plaintext. */
export function decryptRow(
  row: { encrypted_content: string; iv: string; enc_version?: number | null },
  creds: EncryptionCredentials,
  ctx: AadContext,
): Promise<string> {
  return EncryptionService.decryptMessage(
    { encryptedContent: row.encrypted_content, iv: row.iv, enc_version: row.enc_version },
    creds.userId,
    ctx,
  )
}

/** A message row's raw plaintext (bound to `<chatId>/<row.id>`). */
export function decryptMessageRow(
  row: { id: string; encrypted_content: string; iv: string; enc_version?: number | null },
  chatId: string,
  creds: EncryptionCredentials,
): Promise<string> {
  return decryptRow(row, creds, Aad.message(chatId, row.id))
}

/** Decrypt a message row of `chatId` and decode its payload (`content` = the text). */
export async function decryptMessageContent(
  row: { id: string; encrypted_content: string; iv: string; enc_version?: number | null },
  chatId: string,
  creds: EncryptionCredentials,
): Promise<DecodedMessageContent> {
  return decodeMessageContent(await decryptMessageRow(row, chatId, creds))
}

/** Encrypt text for a write bound to `ctx`; the result carries `salt: ''` and `enc_version: 3`. */
export function encryptText(content: string, creds: EncryptionCredentials, ctx: AadContext): Promise<EncryptedPayload> {
  return EncryptionService.encryptMessage(content, creds.userId, ctx)
}

/** Where a message is stored: its chat and its id (the store's `client_id`). */
export interface MessageLocation {
  chatId: string
  messageId: string
}

/** Encode a message's text + extras as its payload and encrypt it for `at`. */
export function encryptMessageContent(
  text: string,
  extras: MessageExtras | undefined,
  creds: EncryptionCredentials,
  at: MessageLocation,
): Promise<EncryptedPayload> {
  return encryptText(encodeMessagePayload(text, extras ? extrasOf(extras) : {}), creds, Aad.message(at.chatId, at.messageId))
}

/** A decrypted message row as a graph `Message`. */
export function rowToMessage(row: EncryptedMessageRow, chatId: string, decoded: DecodedMessageContent | string): Message {
  const fields = typeof decoded === 'string' ? { content: decoded } : decoded
  return {
    id: row.id,
    chatId,
    ...fields,
    sender: row.sender,
    timestamp: row.timestamp,
    parent_message_id: row.parent_message_id ?? undefined,
    has_siblings: row.has_siblings,
    is_fork: row.is_fork,
    isEdited: row.is_edited,
    model: row.model ?? undefined,
    context_event: row.context_event ?? undefined,
  }
}

/**
 * Thrown by `decryptMessages` when the caller's `AbortSignal` fired between
 * batches (a newer load superseded this one).
 */
export class DecryptAbortedError extends Error {
  constructor() {
    super('decryptMessages aborted')
    this.name = 'DecryptAbortedError'
  }
}

/**
 * Decrypt the rows of `getEncryptedMessages`, 50 at a time. Rows that fail
 * (wrong key, corrupt, unsupported version) are dropped and counted.
 */
export async function decryptMessages(
  rows: EncryptedMessageRow[],
  chatId: string,
  creds: EncryptionCredentials,
  signal?: AbortSignal,
): Promise<{ messages: Message[]; failedCount: number }> {
  const BATCH_SIZE = 50
  const results: (Message | null)[] = []
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    if (signal?.aborted) throw new DecryptAbortedError()
    const batch = rows.slice(i, i + BATCH_SIZE)
    results.push(...await Promise.all(batch.map(async (row) => {
      try {
        return rowToMessage(row, chatId, await decryptMessageContent(row, chatId, creds))
      } catch (err) {
        console.warn('Failed to decrypt message', row.id, err)
        return null
      }
    })))
  }
  const messages = results.filter((m): m is Message => m !== null)
  return { messages, failedCount: results.length - messages.length }
}

/** Decrypt an optional encrypted field bound to `ctx`; null when absent or undecryptable. */
export async function decryptOptional(
  encrypted: string | null | undefined,
  iv: string | null | undefined,
  encVersion: number | null | undefined,
  creds: EncryptionCredentials,
  ctx: AadContext,
): Promise<string | null> {
  if (!encrypted || !iv) return null
  try {
    return await EncryptionService.decryptMessage({ encryptedContent: encrypted, iv, enc_version: encVersion }, creds.userId, ctx)
  } catch (err) {
    console.warn('Failed to decrypt field', err)
    return null
  }
}
