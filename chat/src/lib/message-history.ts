import type { Message } from '@/lib/types'

/**
 * Core history builder for `/messages/send` and `/messages/summarize`.
 */

export interface MessageHistoryEntry {
  id?: string
  role: 'user' | 'assistant' | 'system'
  content: string
}

export type PendingUserMessage = {
  id?: string
  content: string
}

type BuildMessageHistoryParams = {
  messages?: Message[]
  stripReasoning?: boolean
  pendingUserMessage?: PendingUserMessage | null
}

/**
 * Remove reasoning from an assistant turn before it is sent back as context.
 *
 * Keeps the visible answer of the malformed shapes models actually produce,
 * so the model never sees a dangling tag or a turn that lost its reply:
 * - `<think>R</think><think>answer` (answer written "inside" reasoning) → `answer`
 * - `R</think>answer` (opening tag lost) → `answer`
 * - `<think>cut-off reasoning` / `answer<think>cut-off` (stopped
 *   mid-reasoning) → the text before the dangling tag
 */
export const stripReasoningForHistory = (content: string): string => {
  const hadCompleteBlock = /<think>[\s\S]*?<\/think>/i.test(content)
  let cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const orphanCloses = [...cleaned.matchAll(/<\/think>/gi)]
  const lastOrphanClose = orphanCloses[orphanCloses.length - 1]
  if (lastOrphanClose) cleaned = cleaned.slice(lastOrphanClose.index + lastOrphanClose[0].length)
  const danglingOpen = /<think>/i.exec(cleaned)
  if (danglingOpen) {
    const before = cleaned.slice(0, danglingOpen.index)
    // Directly after a finished block it's the answer-inside-reasoning
    // shape; anywhere else it's reasoning that was cut off.
    cleaned = hadCompleteBlock && !before.trim()
      ? cleaned.slice(danglingOpen.index + danglingOpen[0].length)
      : before
  }
  return cleaned.trim()
}

const createEphemeralId = (prefix: string) => {
  const globalCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return `${prefix}-${globalCrypto.randomUUID()}`
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

export function buildMessageHistory({
  messages,
  stripReasoning = false,
  pendingUserMessage,
}: BuildMessageHistoryParams): MessageHistoryEntry[] {
  const history: MessageHistoryEntry[] = (messages || []).map((msg) => {
    let content = msg.content
    if (stripReasoning && msg.sender === 'assistant') {
      content = stripReasoningForHistory(content)
    }
    return { id: msg.id, role: msg.sender === 'user' ? 'user' : 'assistant', content }
  })

  if (pendingUserMessage?.content) {
    history.push({
      id: pendingUserMessage.id || createEphemeralId('pending-user'),
      role: 'user',
      content: pendingUserMessage.content,
    })
  }

  return history
}
