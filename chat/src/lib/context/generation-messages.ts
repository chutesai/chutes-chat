/**
 * The model request's messages: history roles, reasoning split/strip, and one
 * leading system message.
 */

import { isDict, pyLStrip, pyStr, pyStrip, pyTruthy } from './py'
import type { ChatMessage, Entry } from './types'

/**
 * Roles a history entry may carry into the payload. 'system' is allowed here
 * because the history's client roles were already coerced to user/assistant
 * and the trimmer then inserts its own summary as a system message.
 */
const ALLOWED_HISTORY_ROLES = new Set(['user', 'assistant', 'system'])

/** Unknown roles become 'user' (the content stays; only the privileged framing goes). */
function normalizeHistoryEntry(entry: Entry): Entry {
  if (!ALLOWED_HISTORY_ROLES.has(entry.role as string)) return { ...entry, role: 'user' }
  return entry
}

const LEADING_THINK_RE = /^\s*<think>([\s\S]*?)<\/think>\s*/
const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

/**
 * Move an assistant turn's leading `<think>` block into `reasoning_content`.
 *
 * Stored replies keep reasoning inline as `<think>R</think>answer`; reasoning
 * models whose templates expect the structured field imitate literal tags in
 * earlier turns. A reasoning-only turn (or an unclosed leading `<think>`, a
 * stream cut mid-reasoning) goes back as empty content plus
 * `reasoning_content`.
 */
export function splitReasoningEntry<T extends Entry>(entry: T): T {
  if (entry.role !== 'assistant' || 'reasoning_content' in entry) return entry
  const content = entry.content
  if (typeof content !== 'string') return entry
  let reasoning: string
  let answer: string
  const match = LEADING_THINK_RE.exec(content)
  if (match) {
    reasoning = pyStrip(match[1] ?? '')
    answer = content.slice(match[0].length)
  } else {
    const unclosed = pyLStrip(content)
    if (!unclosed.startsWith(THINK_OPEN) || unclosed.includes(THINK_CLOSE)) return entry
    reasoning = pyStrip(unclosed.slice(THINK_OPEN.length))
    answer = ''
  }
  // A second, unclosed think tag right after the block: the answer was
  // written "inside" reasoning; only the tag is noise.
  if (answer.startsWith(THINK_OPEN)) answer = answer.slice(THINK_OPEN.length)
  // A dangling tag after answer text is reasoning that was cut off.
  const dangling = answer.indexOf(THINK_OPEN)
  if (dangling !== -1) answer = answer.slice(0, dangling)
  answer = pyStrip(answer.split(THINK_CLOSE).join(''))
  const split: Entry = { ...entry, content: answer }
  if (reasoning) split.reasoning_content = reasoning
  return split as T
}

/**
 * Remove reasoning from an assistant turn, keeping its visible answer
 * (the rules of `stripReasoningForHistory` in lib/message-history.ts,
 * malformed shapes included). A linear scan, never a lazy regex.
 */
export function stripReasoningText(content: string): string {
  const parts: string[] = []
  let pos = 0
  let hadCompleteBlock = false
  for (;;) {
    const openIndex = content.indexOf(THINK_OPEN, pos)
    if (openIndex === -1) break
    const closeIndex = content.indexOf(THINK_CLOSE, openIndex + THINK_OPEN.length)
    if (closeIndex === -1) break
    parts.push(content.slice(pos, openIndex))
    pos = closeIndex + THINK_CLOSE.length
    hadCompleteBlock = true
  }
  parts.push(content.slice(pos))
  let cleaned = parts.join('')
  const orphanClose = cleaned.lastIndexOf(THINK_CLOSE)
  if (orphanClose !== -1) cleaned = cleaned.slice(orphanClose + THINK_CLOSE.length)
  const danglingOpen = cleaned.indexOf(THINK_OPEN)
  if (danglingOpen !== -1) {
    const before = cleaned.slice(0, danglingOpen)
    // Directly after a finished block it's the answer-inside-reasoning
    // shape; anywhere else it's reasoning that was cut off.
    cleaned = hadCompleteBlock && !pyStrip(before)
      ? cleaned.slice(danglingOpen + THINK_OPEN.length)
      : before
  }
  return pyStrip(cleaned)
}

/**
 * Drop earlier assistant turns' `<think>` reasoning, for models without a
 * reasoning channel (they read inline reasoning as reply text and imitate
 * it). Run BEFORE context trimming so the budget counts what is sent.
 * `keepFinal` keeps the last entry verbatim for continue_final_message.
 */
export function stripReasoningFromHistory<T>(messageHistory: T[], options?: { keepFinal?: boolean }): T[]
export function stripReasoningFromHistory<T>(messageHistory: T[] | null | undefined, options?: { keepFinal?: boolean }): T[] | null | undefined
export function stripReasoningFromHistory<T>(
  messageHistory: T[] | null | undefined,
  { keepFinal = false }: { keepFinal?: boolean } = {},
): T[] | null | undefined {
  if (!messageHistory || messageHistory.length === 0) return messageHistory
  const lastIndex = messageHistory.length - 1
  return messageHistory.map((entry, index) => {
    const content = isDict(entry) ? entry.content : undefined
    if (
      typeof content !== 'string'
      || (entry as Entry).role !== 'assistant'
      || (keepFinal && index === lastIndex)
      || (!content.includes(THINK_OPEN) && !content.includes(THINK_CLOSE))
    ) {
      return entry
    }
    return { ...(entry as Entry), content: stripReasoningText(content) } as T
  })
}

export const SYSTEM_NOTE_PREFIX = '[System note: '
export const SYSTEM_NOTE_SUFFIX = ']'

/** Text of a system message; list-of-parts content keeps its text parts. */
function systemText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => isDict(part) && part.type === 'text' && pyTruthy(part.text))
      .map((part) => pyStr((part as Entry).text ?? ''))
      .join('\n')
  }
  return content === null || content === undefined ? '' : pyStr(content)
}

/**
 * Send at most one system message, and only first (Qwen 3.x and Gemma
 * templates reject a system turn after index 0):
 * - a leading run of system messages is merged into one;
 * - a later system message becomes a user turn `[System note: ...]` in
 *   place; empty ones are dropped.
 */
export function normalizeSystemMessages<T>(messages: readonly T[]): T[] {
  const normalized: unknown[] = []
  const leadingSystemParts: string[] = []
  let leadingSystemEntry: Entry | null = null
  let leadingCount = 0
  let inLeadingRun = true
  for (const entry of messages) {
    if (!isDict(entry)) {
      normalized.push(entry)
      inLeadingRun = false
      continue
    }
    if (entry.role !== 'system') {
      inLeadingRun = false
      normalized.push(entry)
      continue
    }
    if (inLeadingRun) {
      leadingCount += 1
      if (leadingSystemEntry === null) {
        leadingSystemEntry = entry
        normalized.push(entry)
      }
      const text = systemText(entry.content)
      if (text) leadingSystemParts.push(text)
      continue
    }
    const text = pyStrip(systemText(entry.content))
    if (!text) continue
    normalized.push({ ...entry, role: 'user', content: `${SYSTEM_NOTE_PREFIX}${text}${SYSTEM_NOTE_SUFFIX}` })
  }
  // Rebuild the leading entry only when something was merged.
  if (leadingSystemEntry !== null && leadingCount > 1) {
    normalized[0] = { ...leadingSystemEntry, content: leadingSystemParts.join('\n\n') }
  }
  return normalized as T[]
}

export interface BuildGenerationMessagesInput {
  systemPrompt: string
  messageHistory: readonly unknown[] | null | undefined
  postHistoryInstructions: string | null | undefined
  userMessage: string | null | undefined
  continueFinalMessage?: boolean
  splitReasoning?: boolean
}

/**
 * System prompt, history (roles normalized; reasoning split out when the
 * model has a reasoning channel, except the message being continued),
 * post-history instructions, then the new user message.
 */
export function buildGenerationMessages({
  systemPrompt,
  messageHistory,
  postHistoryInstructions,
  userMessage,
  continueFinalMessage = false,
  splitReasoning = false,
}: BuildGenerationMessagesInput): ChatMessage[] {
  let history: Entry[] = (messageHistory ?? []).filter(isDict).map(normalizeHistoryEntry)
  if (splitReasoning) {
    // The message being continued must stay byte-identical.
    const lastIndex = history.length - 1
    history = history.map((entry, index) => (
      continueFinalMessage && index === lastIndex ? entry : splitReasoningEntry(entry)
    ))
  }
  const messages: Entry[] = [{ role: 'system', content: systemPrompt }]

  // Post-history instructions sit just before the final turn; under
  // continue_final_message the continued assistant message stays last.
  const last = history[history.length - 1]
  const insertBeforeFinal = Boolean(postHistoryInstructions)
    && (userMessage === null || userMessage === undefined)
    && history.length > 0
    && (last?.role === 'user' || continueFinalMessage)

  if (insertBeforeFinal) {
    messages.push(...history.slice(0, -1))
    messages.push({ role: 'system', content: postHistoryInstructions })
    messages.push(last as Entry)
  } else {
    messages.push(...history)
    if (postHistoryInstructions) messages.push({ role: 'system', content: postHistoryInstructions })
  }

  if (userMessage !== null && userMessage !== undefined) messages.push({ role: 'user', content: userMessage })

  return messages as ChatMessage[]
}
