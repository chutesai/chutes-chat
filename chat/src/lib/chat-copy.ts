/**
 * Fork and duplicate: the server copies the structure, the browser rebinds
 * the content.
 *
 * A v3 ciphertext names its chat and message in its associated data. POST
 * /chats/{id}/fork and /duplicate copy rows (new ids, same parents,
 * timestamps, file links, active message, `parent_chat_id`/
 * `fork_message_id`) with the ciphertext as-is, so every copy is still bound
 * to the source chat and source message id and wouldn't decrypt where it
 * now is. The browser then:
 *
 *   1. reads the copy's rows and the source's, and pairs each copy with its
 *      source by ciphertext (a copy carries its source's IV and ciphertext
 *      byte for byte; IVs are random, so the pairing is exact);
 *   2. decrypts each copy with its source's associated data and encrypts
 *      the same plaintext for the new chat and the copy's own id;
 *   3. replaces the copies' ciphertext with POST /messages/batch/reencrypt
 *      (≤ 500 per call; not an edit: no `is_edited`, the tree untouched);
 *   4. re-encrypts the copied title, system prompt and cached summary for
 *      the new chat through their usual endpoints.
 *
 * Nothing reaches the server as plaintext. If any step fails, the copy is
 * deleted.
 */

import * as api from './api'
import { Aad, ENC_VERSION } from './encryption'
import { decryptRow, encryptText, type EncryptionCredentials } from './utils/encryptionHelper'

const CONTENT_BATCH = 200

export type ChatCopyScope =
  /** Root → `messageId` (no siblings, nothing after it); that message's copy is active. */
  | { kind: 'fork'; messageId: string }
  /** Every message and branch; the source's active leaf stays active. */
  | { kind: 'duplicate' }

export interface CopyChatInput {
  sourceChatId: string
  scope: ChatCopyScope
  creds: EncryptionCredentials
}

export interface CopiedChat {
  chat: api.ChatDetail
  /** Source message id → the copy's id. */
  messageIdMap: Map<string, string>
}

export class ChatCopyError extends Error {
  constructor(message = 'The copy couldn’t be made readable. Please try again.') {
    super(message)
    this.name = 'ChatCopyError'
  }
}

async function contentRows(ids: string[]): Promise<api.MessageContentPayload[]> {
  const rows: api.MessageContentPayload[] = []
  for (let i = 0; i < ids.length; i += CONTENT_BATCH) {
    rows.push(...(await api.getMessageContentBatch(ids.slice(i, i + CONTENT_BATCH))).messages)
  }
  return rows
}

/** The source ids a copy came from: the path root → `messageId` (fork), or every message. */
export function sourceIdsFor(nodes: Array<{ id: string; parent_id: string | null }>, scope: ChatCopyScope): string[] {
  if (scope.kind === 'duplicate') return nodes.map((n) => n.id)
  const parents = new Map(nodes.map((n) => [n.id, n.parent_id]))
  const path: string[] = []
  const seen = new Set<string>()
  let cursor: string | null | undefined = scope.messageId
  while (cursor && parents.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor)
    path.push(cursor)
    cursor = parents.get(cursor)
  }
  return path.reverse()
}

/** A row's ciphertext identity (IVs are random per encryption, so this pairs a copy with its source). */
const ciphertextKey = (row: { iv: string; encrypted_content: string }) => `${row.iv}\u0000${row.encrypted_content}`

/** Fork or duplicate `sourceChatId`, then rebind every copied ciphertext to the new chat. */
export async function copyChat({ sourceChatId, scope, creds }: CopyChatInput): Promise<CopiedChat> {
  const copy = scope.kind === 'fork'
    ? await api.forkChat(sourceChatId, scope.messageId)
    : await api.duplicateChat(sourceChatId)
  const chatId = copy.id
  try {
    // 1. Pair each copied row with its source row.
    const [copyMeta, sourceMeta] = await Promise.all([
      api.getMessageTreeMetadata(chatId),
      api.getMessageTreeMetadata(sourceChatId),
    ])
    if (copyMeta.truncated || sourceMeta.truncated) throw new ChatCopyError('This chat is too large to copy.')
    const [copyRows, sourceRows] = await Promise.all([
      contentRows(copyMeta.messages.map((m) => m.id)),
      contentRows(sourceIdsFor(sourceMeta.messages, scope)),
    ])
    const sourceByCiphertext = new Map(sourceRows.map((row) => [ciphertextKey(row), row.id]))
    const idMap = new Map<string, string>()

    // 2. Decrypt as the source, encrypt for the copy.
    const rebound: Array<{ id: string; encrypted_content: string; iv: string; enc_version: number }> = []
    for (const row of copyRows) {
      const sourceId = sourceByCiphertext.get(ciphertextKey(row))
      if (!sourceId) throw new ChatCopyError()
      idMap.set(sourceId, row.id)
      const plaintext = await decryptRow(row, creds, Aad.message(sourceChatId, sourceId))
      const encrypted = await encryptText(plaintext, creds, Aad.message(chatId, row.id))
      rebound.push({ id: row.id, encrypted_content: encrypted.encryptedContent, iv: encrypted.iv, enc_version: encrypted.enc_version })
    }

    // 3. Replace the copies' ciphertext.
    for (let i = 0; i < rebound.length; i += api.REENCRYPT_BATCH_MAX) {
      await api.reencryptMessages(chatId, rebound.slice(i, i + api.REENCRYPT_BATCH_MAX))
    }

    // 4. The chat's own encrypted fields, copied as-is too.
    if (copy.title_encrypted && copy.title_iv) {
      const title = await decryptRow(
        { encrypted_content: copy.title_encrypted, iv: copy.title_iv, enc_version: copy.title_enc_version },
        creds,
        Aad.title(sourceChatId),
      )
      const encrypted = await encryptText(title, creds, Aad.title(chatId))
      await api.updateChatTitle(chatId, { title_encrypted: encrypted.encryptedContent, title_iv: encrypted.iv, title_enc_version: ENC_VERSION })
    }
    if (copy.system_prompt_encrypted && copy.system_prompt_iv) {
      const prompt = await decryptRow(
        { encrypted_content: copy.system_prompt_encrypted, iv: copy.system_prompt_iv, enc_version: copy.system_prompt_enc_version },
        creds,
        Aad.systemPrompt(sourceChatId),
      )
      const encrypted = await encryptText(prompt, creds, Aad.systemPrompt(chatId))
      await api.updateChatSystemPrompt(chatId, {
        system_prompt_encrypted: encrypted.encryptedContent,
        system_prompt_iv: encrypted.iv,
        system_prompt_enc_version: ENC_VERSION,
      })
    }
    // The server kept the summary only when it covers copied messages, with the ids remapped.
    if (copy.cached_summary_encrypted && copy.cached_summary_iv && copy.cached_summary_message_ids?.length) {
      const summary = await decryptRow(
        { encrypted_content: copy.cached_summary_encrypted, iv: copy.cached_summary_iv, enc_version: copy.cached_summary_enc_version },
        creds,
        Aad.summary(sourceChatId),
      ).catch(() => null)
      if (summary !== null) {
        const encrypted = await encryptText(summary, creds, Aad.summary(chatId))
        await api.updateChatCachedSummary(chatId, {
          encrypted_content: encrypted.encryptedContent,
          iv: encrypted.iv,
          salt: '',
          message_ids: copy.cached_summary_message_ids,
          enc_version: ENC_VERSION,
          invalidate_snapshot: false,
        })
      } else {
        await api.deleteChatCachedSummary(chatId)
      }
    }
    return { chat: await api.getChat(chatId), messageIdMap: idMap }
  } catch (err) {
    await api.deleteChat(chatId).catch(() => {})
    throw err
  }
}
