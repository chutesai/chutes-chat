/**
 * Context fitting in the browser: trim or summarize a chat's history into the
 * model window.
 *
 * The summarizer calls an injected `SummaryCall`. Errors it rejects with for
 * which `isPassThroughError` is true (e.g. billing refusals) propagate
 * unchanged, without a retry; an aborted `signal` rejects with its reason and
 * is never turned into a SummarizationError. Wall-clock deadlines read the
 * injected `now()` (epoch ms).
 */

import { contentText, countImages, IMAGE_TOKEN_ESTIMATE } from './content-parts'
import { fdiv, isDict, pyEqual, pyFloat, pyInt, pyLStrip, pyMax, pyMin, pyRound, pyStr, pyStrip, pyTruthy } from './py'
import { estimateTokenCount, heuristicTokenCounter, type TokenCounter } from './tokens'
import {
  lengthOrGuess,
  modelFactsFrom,
  type ChatMessage,
  type Entry,
  type ModelFacts,
  type SummaryCall,
  type SummaryRequest,
} from './types'

/** Context summarization failed after exhausting its retries. */
export class SummarizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SummarizationError'
  }
}

/** `summarizeNowCore` found nothing before the latest user turn that the cached summary doesn't cover. */
export class NothingToSummarizeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NothingToSummarizeError'
  }
}

export const VALID_CONTEXT_TRIM_STRATEGIES = new Set(['remove_oldest', 'summarize', 'none'])
export const DEFAULT_CONTEXT_TRIM_STRATEGY = 'summarize'
export const DEFAULT_SUMMARIZE_PERCENT = 50
export const DEFAULT_TRIM_TARGET_PERCENT = 50
export const MIN_SUMMARIZE_PERCENT = 10
export const MAX_SUMMARIZE_PERCENT = 90
export const MIN_TRIM_TARGET_PERCENT = 10
export const MAX_TRIM_TARGET_PERCENT = 100

/** Default summary model (supports structured outputs); the chat settings can pick another. */
export const DEFAULT_SUMMARY_MODEL = 'Qwen/Qwen3.6-27B-TEE'

export const USER_LABEL = 'User'
export const ASSISTANT_LABEL = 'Assistant'

/**
 * Per-message chat-template overhead the "role: content" count can't see
 * (~4 tokens per turn), reserved only past the first 32 messages so short
 * chats keep their exact budget.
 */
export const PER_MESSAGE_TOKEN_OVERHEAD = 4
export const PER_MESSAGE_OVERHEAD_FREE_COUNT = 32

/** Hard cap on summarizer calls for one fit (initial summary plus expansion rounds). */
export const MAX_SUMMARIZER_LLM_CALLS = 6

/**
 * Wall-clock cap on the summarizer work behind one send. Past it no new
 * attempt starts and the one in flight is cut off, so the summarize path takes
 * its failure route (hard trim, `summary_failed`).
 */
export const SUMMARIZE_DEADLINE_SECONDS = 600

export const SUMMARY_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'json_schema',
  json_schema: {
    name: 'conversation_summary',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description:
            'A concise but detailed summary of the conversation that preserves names, facts, decisions, code or data details, and open threads.',
        },
        key_entities: {
          type: 'array',
          items: { type: 'string' },
          description: 'People, projects, files, products, places or other named things the conversation is about.',
        },
        open_threads: {
          type: 'array',
          items: { type: 'string' },
          description: 'Unresolved topics, questions, or tasks that should be remembered.',
        },
      },
      required: ['summary', 'key_entities', 'open_threads'],
      additionalProperties: false,
    },
  },
}

/** A summary generated during fitting, for the client to cache. */
export interface GeneratedSummary {
  text: string
  message_ids: string[]
}

export interface ContextTrimResult {
  message_history: ChatMessage[]
  original_token_count: number | null
  final_token_count: number | null
  /** Chat-template overhead of the final prompt, on top of `final_token_count`. */
  template_overhead_tokens: number
  system_prompt_token_count: number | null
  context_limit: number | null
  target_token_limit: number | null
  strategy: string
  /** Percent OR count, whichever the chat is configured with; the other is null. */
  trim_target_percent: number | null
  trim_message_count: number | null
  summarize_percent: number | null
  summarize_message_count: number | null
  trimmed: boolean
  summary_used: boolean
  summary_model: string | null
  summary_temperature: number | null
  generated_summary: GeneratedSummary | null
  /** Ids of the history messages in the final context (the summary excluded). */
  context_message_ids: string[]
  summary_in_context: boolean
  /** Summarization ran and no summary is in the final context. */
  summary_failed: boolean
  summary_failure_reason: string | null
}

export interface SummarizerBudget {
  llmCalls: number
  /** An instant in `now()` ms; null for none. */
  deadline?: number | null
}

/** What the summarizer and the token counts run on. */
export interface SummarizerDeps {
  summarize: SummaryCall
  /** Catalog facts of a model (the summary model's window and output cap). Default: unknown model. */
  facts?: (model: string) => ModelFacts
  /** Token counts. Default: the 4-chars/token heuristic. */
  counter?: TokenCounter
  isPassThroughError?: (error: unknown) => boolean
  /** Epoch milliseconds. Default: `Date.now`. */
  now?: () => number
  signal?: AbortSignal
}

// ---------------------------------------------------------------------------
// Settings normalization
// ---------------------------------------------------------------------------

export function normalizeStrategy(strategy: unknown): string {
  return typeof strategy === 'string' && VALID_CONTEXT_TRIM_STRATEGIES.has(strategy)
    ? strategy
    : DEFAULT_CONTEXT_TRIM_STRATEGY
}

function normalizeTrimTargetPercent(value: unknown): number | null {
  if (value === null || value === undefined) return DEFAULT_TRIM_TARGET_PERCENT
  const numeric = pyFloat(value)
  if (numeric === null || numeric <= 0) return null
  return pyRound(pyMin(MAX_TRIM_TARGET_PERCENT, pyMax(MIN_TRIM_TARGET_PERCENT, numeric)))
}

function normalizeSummarizePercent(value: unknown): number {
  if (value === null || value === undefined) return DEFAULT_SUMMARIZE_PERCENT
  const numeric = pyFloat(value)
  if (numeric === null || numeric <= 0) return DEFAULT_SUMMARIZE_PERCENT
  return pyRound(pyMin(MAX_SUMMARIZE_PERCENT, pyMax(MIN_SUMMARIZE_PERCENT, numeric)))
}

function normalizeMessageCount(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const numeric = pyInt(value)
  if (numeric === null || numeric <= 0) return null
  return numeric
}

export function normalizeSummaryRefreshStrategy(value: unknown): 'incremental' | 'full' {
  return value === 'incremental' || value === 'full' ? value : 'incremental'
}

function resolveSummarizeCount(messageCount: number, summarizePercent: number, summarizeMessageCount: number | null = null): number {
  if (messageCount <= 1) return 0
  if (summarizeMessageCount !== null) {
    return Math.max(1, Math.min(pyRound(summarizeMessageCount), messageCount - 1))
  }
  const count = pyRound(messageCount * (summarizePercent / 100))
  return Math.max(1, Math.min(count, messageCount - 1))
}

/**
 * Room left for the summary (or for how much an existing one grows) when
 * sizing one summarize pass; at most a quarter of the target.
 */
const SUMMARY_FIT_RESERVE_TOKENS = 4096

function numOr0(value: unknown): number {
  return typeof value === 'number' && value ? value : 0
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * How many of the oldest messages one summarize pass must cover so the rest,
 * plus a summary, fits `target`. Always leaves one message; 0 when it fits.
 */
function messagesNeededToFit(counts: readonly unknown[], total: number | null, target: number | null): number {
  if (total === null || target === null || total <= target || counts.length <= 1) return 0
  const excess = total - target + Math.min(SUMMARY_FIT_RESERVE_TOKENS, Math.max(1, fdiv(target, 4)))
  let covered = 0
  for (let index = 0; index < counts.length - 1; index += 1) {
    covered += numOr0(counts[index])
    if (covered >= excess) return index + 1
  }
  return counts.length - 1
}

function resolveTrimCount(messageCount: number, trimPercent: number): number {
  if (messageCount <= 1) return 0
  const count = pyRound(messageCount * (trimPercent / 100))
  return Math.max(1, Math.min(count, messageCount - 1))
}

function countUserTurns(messages: readonly Entry[]): number {
  return messages.filter((message) => message.role === 'user').length
}

function isSummaryTurn(turns: number, every: number): boolean {
  return turns >= every && turns % every === 0
}

function shouldAutoSummarize(
  history: readonly Entry[],
  cachedSummary: Entry | null,
  every: number | null,
  lastSummarizedMessageId: string | null,
): boolean {
  if (!every) return false
  const turns = countUserTurns(history)
  if (turns < every) return false
  const [cacheMatches, cacheCovers] = checkCachedSummaryMatch(history, cachedSummary, lastSummarizedMessageId)
  if (cacheMatches && cachedSummary) {
    return isSummaryTurn(countUserTurns(history.slice(cacheCovers)), every)
  }
  return isSummaryTurn(turns, every)
}

/**
 * Index of the first message an explicit trim count (or "Summarize now")
 * must keep: the latest user turn and everything after it; the final message
 * when there is no user turn.
 */
export function protectedTailStart(history: readonly Entry[]): number {
  if (!history.length) return 0
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const role = (history[index] as Entry).role
    if (typeof role === 'string' && role.toLowerCase() === 'user') return index
  }
  return history.length - 1
}

function applyTrimMessageCount(
  history: Entry[],
  counts: unknown[],
  total: number,
  trimMessageCount: number | null,
  protectedPrefixCount = 0,
): [Entry[], unknown[], number, boolean] {
  if (trimMessageCount === null || trimMessageCount <= 0) return [history, counts, total, false]
  if (protectedPrefixCount >= history.length) return [history, counts, total, false]
  const tailStart = protectedTailStart(history)
  const maxRemovable = Math.max(0, tailStart - protectedPrefixCount)
  const removeCount = Math.min(pyRound(trimMessageCount), maxRemovable)
  if (removeCount <= 0) return [history, counts, total, false]
  const trimIndex = protectedPrefixCount + removeCount
  const removed = counts.length ? counts.slice(protectedPrefixCount, trimIndex) : []
  const trimmedTotal = total - removed.reduce<number>((sum, count) => sum + numOr0(count), 0)
  const trimmedHistory = [...history.slice(0, protectedPrefixCount), ...history.slice(trimIndex)]
  const trimmedCounts = counts.length ? [...counts.slice(0, protectedPrefixCount), ...counts.slice(trimIndex)] : []
  return [trimmedHistory, trimmedCounts, trimmedTotal, true]
}

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

/** Remove `<think>...</think>` blocks, truncating at an unterminated open tag (a linear scan). */
export function stripThinkBlocks(text: string | null | undefined): string {
  const source = text || ''
  const parts: string[] = []
  let pos = 0
  for (;;) {
    const openIndex = source.indexOf(THINK_OPEN, pos)
    if (openIndex === -1) {
      parts.push(source.slice(pos))
      break
    }
    parts.push(source.slice(pos, openIndex))
    const closeIndex = source.indexOf(THINK_CLOSE, openIndex + THINK_OPEN.length)
    if (closeIndex === -1) break
    pos = closeIndex + THINK_CLOSE.length
  }
  return pyStrip(parts.join(''))
}

/** The text a history entry is counted as: `role: content`, images as `[image]`. */
export function formatMessageForCount(role: unknown, content: unknown): string {
  let roleValue = pyStrip(typeof role === 'string' ? role : 'user').toLowerCase() || 'user'
  if (!['system', 'user', 'assistant'].includes(roleValue)) roleValue = 'user'
  let cleaned: string
  if (content === null || content === undefined) cleaned = ''
  else if (typeof content === 'string') cleaned = pyStrip(content)
  else if (Array.isArray(content)) cleaned = pyStrip(contentText(content))
  else cleaned = pyStrip(pyStr(content))
  return cleaned ? `${roleValue}: ${cleaned}` : `${roleValue}:`
}

function extractContextMessageIds(history: readonly Entry[]): string[] {
  const ids: string[] = []
  for (const message of history) {
    if (pyTruthy(message.id)) ids.push(message.id as string)
  }
  return ids
}

const SUMMARY_PREFIX = 'Summary of earlier conversation:'

function summaryInContext(history: readonly Entry[]): boolean {
  return history.some((message) => (
    message.role === 'system' && typeof message.content === 'string' && message.content.startsWith(SUMMARY_PREFIX)
  ))
}

function templateOverheadTokens(messageCount: number): number {
  return PER_MESSAGE_TOKEN_OVERHEAD * Math.max(0, messageCount - PER_MESSAGE_OVERHEAD_FREE_COUNT)
}

function finalizeTrimResult(result: ContextTrimResult, hasUserMessage: boolean): ContextTrimResult {
  const history = (result.message_history ?? []) as Entry[]
  result.context_message_ids = extractContextMessageIds(history)
  result.summary_in_context = summaryInContext(history)
  result.template_overhead_tokens = templateOverheadTokens(history.length + (hasUserMessage ? 1 : 0))
  return result
}

function buildTokenCountTexts(systemPrompt: string, history: readonly Entry[], userMessage: string | null): string[] {
  const messages: Entry[] = [{ role: 'system', content: systemPrompt }, ...history]
  if (userMessage !== null) messages.push({ role: 'user', content: userMessage })
  return messages.map((message) => formatMessageForCount(message.role, message.content))
}

/** Per counted text (system, history..., user): the flat estimate of the images it carries. */
function imageTokenEstimates(history: readonly Entry[], userMessage: string | null): number[] {
  const estimates = [0, ...history.map((message) => IMAGE_TOKEN_ESTIMATE * countImages(message.content))]
  if (userMessage !== null) estimates.push(0)
  return estimates
}

/** Counts of [system, ...history, user?] and their total, or [null, null] when unavailable. */
export function getTokenCounts(
  counter: TokenCounter,
  model: string,
  systemPrompt: string,
  history: readonly Entry[],
  userMessage: string | null,
): [unknown[] | null, number | null] {
  const texts = buildTokenCountTexts(systemPrompt, history, userMessage)
  const estimates = imageTokenEstimates(history, userMessage)
  const raw = counter.batch(model, texts)
  if (raw === null || raw === undefined) return [null, null]
  if (raw.length !== texts.length) return [null, null]
  let counts: unknown[] = [...raw]
  if (estimates.some((estimate) => estimate)) {
    counts = counts.map((count, index) => (isInt(count) ? count + (estimates[index] ?? 0) : count))
  }
  let total = 0
  for (const count of counts) if (isInt(count)) total += count
  return [counts, total]
}

/**
 * Drop the oldest messages until `total` fits `limit`, never past the
 * protected prefix plus the final message. When even that set is over the
 * limit the returned total says so.
 */
function trimOldestMessages(
  history: Entry[],
  counts: readonly unknown[],
  total: number,
  limit: number,
  protectedPrefixCount = 0,
): [Entry[], number] {
  const trimFloor = history.length ? Math.max(protectedPrefixCount, history.length - 1) : 0
  let trimIndex = protectedPrefixCount
  while (total > limit && trimIndex < Math.min(counts.length, trimFloor)) {
    total -= numOr0(counts[trimIndex])
    trimIndex += 1
  }
  if (trimIndex <= protectedPrefixCount) return [history, total]
  return [[...history.slice(0, protectedPrefixCount), ...history.slice(trimIndex)], total]
}

/**
 * Last resort: drop the oldest messages without summarizing, keeping the
 * protected prefix (an applied cached summary). Null when nothing can be
 * dropped.
 */
function emergencyHardTrim(
  counter: TokenCounter,
  model: string,
  systemPrompt: string,
  history: Entry[],
  userMessage: string | null,
  targetLimit: number,
  protectedPrefixCount = 0,
): [Entry[], unknown[], number] | null {
  if (!history.length) return null
  const [counts, total] = getTokenCounts(counter, model, systemPrompt, history, userMessage)
  if (total === null || counts === null) return null
  const historyCounts = counts.slice(1, 1 + history.length)
  const [trimmedHistory, trimmedTotal] = trimOldestMessages(history, historyCounts, total, targetLimit, protectedPrefixCount)
  if (trimmedHistory.length === history.length) return null
  const [newCounts, newTotal] = getTokenCounts(counter, model, systemPrompt, trimmedHistory, userMessage)
  if (newTotal === null || newCounts === null) return [trimmedHistory, [], trimmedTotal]
  return [trimmedHistory, newCounts.slice(1, 1 + trimmedHistory.length), newTotal]
}

/** The summary's completion budget: 8192 at least (reasoning models think before the JSON). */
function computeSummaryMaxTokens(inputTokens: number | null): number {
  if (!inputTokens || inputTokens <= 0) return 8192
  return Math.max(8192, fdiv(inputTokens, 2))
}

/** Below this much completion room the summarizer input shrinks instead of the budget. */
const MIN_SUMMARY_COMPLETION_TOKENS = 2048
/** Chat-template scaffolding the count of the raw prompt texts can't see. */
const SUMMARY_TEMPLATE_SLACK_TOKENS = 256
/** Bound on drop-newest rounds before one attempt. */
const MAX_PROACTIVE_SHRINK_ROUNDS = 8

function countSummarizerInput(counter: TokenCounter, model: string, systemPrompt: string, userPrompt: string): number {
  const combined = `${systemPrompt}\n${userPrompt}`
  const count = counter.single(model, combined)
  if (isInt(count) && count >= 0) return count
  return estimateTokenCount(combined)
}

const SUMMARY_SCHEMA_TEXT = 'Respond with a JSON object matching this schema:\n'
  + '{"summary": "<string: concise but detailed summary>", '
  + '"key_entities": ["<string: person, project, file or other named thing>", ...], '
  + '"open_threads": ["<string: unresolved topic, question or task>", ...]}\n'
  + 'All three fields are required. Do not include any other text in your response.'

const MAX_SUMMARIZE_ATTEMPTS = 3

/** Cap on expansion rounds (each a summarizer call) inside one fit. */
export const MAX_EXPANSION_ROUNDS = 6

/** After the first expansion round, each must shrink the context by at least this fraction. */
export const MIN_EXPANSION_PROGRESS_RATIO = 0.1

/**
 * The summary text of a structured answer. Plain prose (a model that ignored
 * the JSON format) is accepted; anything that looks like JSON but isn't an
 * object, or is truncated, is a parse failure (null) so the caller retries.
 */
export function parseSummaryResponse(responseText: string | null | undefined): string | null {
  const cleaned = stripThinkBlocks(responseText)
  if (!cleaned) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    // Python's json also reads the bare NaN / Infinity literals (not objects).
    if (/^-?(?:NaN|Infinity)$/.test(cleaned)) return null
    if (/^[{[]/.test(pyLStrip(cleaned))) return null
    return cleaned
  }
  if (!isDict(parsed)) return null

  let summaryText = 'summary' in parsed ? parsed.summary : ''
  // `key_characters` is accepted as an alias of `key_entities`.
  let keyEntities = 'key_entities' in parsed
    ? parsed.key_entities
    : ('key_characters' in parsed ? parsed.key_characters : [])
  let openThreads = 'open_threads' in parsed ? parsed.open_threads : []
  if (typeof summaryText !== 'string') summaryText = ''
  if (!Array.isArray(keyEntities)) keyEntities = []
  if (!Array.isArray(openThreads)) openThreads = []

  const entities = keyEntities as unknown[]
  const threads = openThreads as unknown[]
  const parts = [summaryText as string]
  if (entities.length) parts.push(`\n\nKey entities: ${entities.map(pyStr).join(', ')}`)
  if (threads.length) parts.push(`\n\nOpen threads: ${threads.map(pyStr).join('; ')}`)
  const result = pyStrip(parts.join(''))
  return result || null
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

function errorStatus(error: unknown): unknown {
  if (!error || typeof error !== 'object') return undefined
  const candidate = error as { status?: unknown; response?: { status?: unknown } }
  return candidate.status ?? candidate.response?.status
}

function isTimeoutError(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'TimeoutError'
}

type CallOutcome = { ok: true; answer: unknown } | { ok: false; timedOut: boolean; error?: unknown }

/**
 * One summarizer call, cut off at `timeLeftMs` (null: no deadline). The call
 * gets a signal that aborts at the deadline or with the caller's signal.
 */
async function callSummarizer(request: SummaryRequest, timeLeftMs: number | null, deps: SummarizerDeps): Promise<CallOutcome> {
  const outer = deps.signal
  throwIfAborted(outer)
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const onOuterAbort = () => controller.abort(abortReason(outer as AbortSignal))
  outer?.addEventListener('abort', onOuterAbort, { once: true })
  const cutOff = () => {
    timedOut = true
    controller.abort(new DOMException('The summarization deadline passed.', 'TimeoutError'))
  }
  try {
    if (timeLeftMs !== null) {
      if (timeLeftMs <= 0) return { ok: false, timedOut: true }
      timer = setTimeout(cutOff, timeLeftMs)
    }
    const call = Promise.resolve().then(() => deps.summarize(request, controller.signal))
    call.catch(() => undefined)
    const stopped = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    stopped.catch(() => undefined)
    const answer = await Promise.race([call, stopped])
    return { ok: true, answer }
  } catch (error) {
    if (outer?.aborted) throw abortReason(outer)
    if (timedOut || isTimeoutError(error)) return { ok: false, timedOut: true }
    if (deps.isPassThroughError?.(error)) throw error
    return { ok: false, timedOut: false, error }
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onOuterAbort)
  }
}

export interface SummarizeMessagesOptions {
  previousSummary?: string | null
  temperature?: number | null
  /**
   * Shared call/time budget of one fit: each attempt spends a call; none
   * starts once the calls are spent or the deadline passed, and the one in
   * flight is cut off at the deadline. null: unbounded.
   */
  budget?: SummarizerBudget | null
}

const DEFAULT_FACTS = (_model: string): ModelFacts => modelFactsFrom(undefined)

/**
 * Summarize `messagesToSummarize` with the summary model. Returns
 * `[summaryText, coveredMessages]`: the covered messages are the PREFIX of
 * the input whose content reached the accepted summary (shrinks drop the
 * newest lines), so the rest stays in context verbatim and the cached ids
 * stay a prefix of the history. `[null, []]` on failure.
 */
export async function summarizeMessages(
  messagesToSummarize: readonly Entry[],
  model: string,
  options: SummarizeMessagesOptions,
  deps: SummarizerDeps,
): Promise<[string | null, Entry[]]> {
  const counter = deps.counter ?? heuristicTokenCounter
  const now = deps.now ?? Date.now
  const facts = (deps.facts ?? DEFAULT_FACTS)(model)
  const { previousSummary = null, temperature = null, budget = null } = options
  throwIfAborted(deps.signal)

  // (message index, formatted line): shrinks map back to the excluded messages.
  let entries: Array<[number, string]> = []
  messagesToSummarize.forEach((message, index) => {
    const role = message.role
    if (role === 'system') return
    const content = stripThinkBlocks(contentText(message.content))
    if (!content) return
    entries.push([index, `${role === 'user' ? USER_LABEL : ASSISTANT_LABEL}: ${content}`])
  })

  if (!entries.length && !previousSummary) return [null, []]

  // Shrinks only drop from the end, so `entries` stays a prefix of this.
  const allEntries = [...entries]

  let systemPrompt = 'You are summarizing a conversation to compress context while preserving detail.\n'
    + 'Create a concise but detailed summary that keeps names, actions, decisions, tone shifts, and open threads.\n'
    + 'Do NOT convert this into abstract memories or generic takeaways.\n'
    + 'Keep it information-dense and faithful to the original conversation.\n'
    + `Use "${USER_LABEL}" for the user and "${ASSISTANT_LABEL}" for the assistant when referring to speakers.\n\n`
    + SUMMARY_SCHEMA_TEXT

  let previousSummaryBlock = ''
  if (previousSummary) {
    systemPrompt += '\n\nYou are given a previous summary covering earlier parts of this conversation. '
      + 'You MUST preserve all key entities, open threads, important decisions, facts, and '
      + 'context from that summary. Merge them with the new conversation into one unified summary. '
      + 'Do NOT drop details from the previous summary unless they are explicitly resolved in the new conversation.'
    previousSummaryBlock = `Previous summary of earlier conversation:\n${previousSummary}\n\n`
  }

  const coveredMessages = (): Entry[] => {
    if (entries.length === allEntries.length) return [...messagesToSummarize]
    const firstDropped = (allEntries[entries.length] as [number, string])[0]
    return messagesToSummarize.slice(0, firstDropped)
  }

  // The completion budget shares the summary model's window with the input.
  const modelContextLength = lengthOrGuess(facts.contextLength)
  const modelMaxOutput = lengthOrGuess(facts.maxOutputLength)

  const dropNewestQuarter = (): number => {
    if (!entries.length) return 0
    const trimCount = Math.max(1, fdiv(entries.length, 4))
    entries = entries.slice(0, entries.length - trimCount)
    return trimCount
  }

  const buildUserPrompt = (): string => {
    const conversation = entries.map(([, line]) => line).join('\n\n')
    if (previousSummaryBlock) {
      return `${previousSummaryBlock}New conversation since that summary:\n${conversation}\n\n`
        + 'Create a unified summary that preserves all important details from both '
        + 'the previous summary and the new conversation.'
    }
    return `Conversation:\n${conversation}\n\nSummarize the conversation.`
  }

  /** The user prompt and the completion budget clamped into the window (shrinking the input first). */
  const resolvePromptAndBudget = (): [string, number] => {
    let userPrompt = buildUserPrompt()
    let inputTokens = countSummarizerInput(counter, model, systemPrompt, userPrompt)
    for (let round = 0; round < MAX_PROACTIVE_SHRINK_ROUNDS; round += 1) {
      const available = modelContextLength - inputTokens - SUMMARY_TEMPLATE_SLACK_TOKENS
      if (available >= MIN_SUMMARY_COMPLETION_TOKENS || entries.length <= 1) break
      dropNewestQuarter()
      userPrompt = buildUserPrompt()
      inputTokens = countSummarizerInput(counter, model, systemPrompt, userPrompt)
    }
    const available = modelContextLength - inputTokens - SUMMARY_TEMPLATE_SLACK_TOKENS
    return [userPrompt, Math.min(computeSummaryMaxTokens(inputTokens), Math.max(512, available))]
  }

  const timeLeft = (): number | null => {
    const deadline = budget?.deadline
    return deadline === null || deadline === undefined ? null : deadline - now()
  }

  for (let attempt = 0; attempt < MAX_SUMMARIZE_ATTEMPTS; attempt += 1) {
    throwIfAborted(deps.signal)
    if (budget) {
      if ((budget.llmCalls ?? 0) <= 0) return [null, []]
      const left = timeLeft()
      if (left !== null && left <= 0) return [null, []]
      budget.llmCalls -= 1
    }

    const [userPrompt, maxTokens] = resolvePromptAndBudget()
    const request: SummaryRequest = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: temperature ?? 0.7,
      // max_tokens never exceeds the summary model's output cap.
      maxTokens: maxTokens > 0 ? Math.min(maxTokens, modelMaxOutput) : null,
      responseFormat: SUMMARY_RESPONSE_SCHEMA,
    }
    const outcome = await callSummarizer(request, timeLeft(), deps)
    throwIfAborted(deps.signal)

    if (!outcome.ok) {
      if (outcome.timedOut) return [null, []]
      // A 400 means this payload is unacceptable (a window overflow the
      // estimates missed): shrink like a length hit. Other errors retry as-is.
      if (errorStatus(outcome.error) === 400) {
        dropNewestQuarter()
        if (!entries.length) return [null, []]
      }
      continue
    }

    let responseText = ''
    let finishReason: string | null = null
    const answer = outcome.answer
    if (typeof answer === 'string') {
      responseText = answer
    } else if (isDict(answer)) {
      responseText = typeof answer.text === 'string' ? answer.text : ''
      finishReason = typeof answer.finishReason === 'string' ? answer.finishReason : null
    }

    if (finishReason === 'length') {
      // Truncated at max_tokens: give the model less to read (which also
      // grows the next budget). Dropped messages are not reported as covered.
      dropNewestQuarter()
      if (!entries.length) return [null, []]
      continue
    }

    const parsed = parseSummaryResponse(responseText)
    if (parsed) return [parsed, coveredMessages()]
    // Unparseable: retry as-is.
  }
  return [null, []]
}

/**
 * Whether the cached summary covers the oldest messages of the history:
 * `[matches, messagesCovered]`. Client cache payloads are untrusted: wrong
 * types read as "no usable cache". A stale `lastSummarizedMessageId` (another
 * branch) still reuses a summary whose ids are a prefix of this history.
 */
export function checkCachedSummaryMatch(
  history: readonly Entry[],
  cachedSummary: unknown,
  _lastSummarizedMessageId: string | null = null,
): [boolean, number] {
  if (!cachedSummary || !isDict(cachedSummary)) return [false, 0]
  const cachedIds = 'message_ids' in cachedSummary ? cachedSummary.message_ids : []
  const cachedText = 'text' in cachedSummary ? cachedSummary.text : ''
  if (!Array.isArray(cachedIds) || typeof cachedText !== 'string') return [false, 0]
  if (cachedIds.some((id) => typeof id !== 'string')) return [false, 0]
  if (!cachedIds.length || !cachedText) return [false, 0]
  if (cachedIds.length > history.length) return [false, 0]
  for (let index = 0; index < cachedIds.length; index += 1) {
    if ((history[index] as Entry).id !== cachedIds[index]) return [false, 0]
  }
  return [true, cachedIds.length]
}

export interface ApplyContextTrimmingOptions {
  model: string
  systemPrompt: string
  messageHistory: unknown
  userMessage: string | null | undefined
  contextLimit: number | null | undefined
  strategy?: unknown
  trimTargetPercent?: unknown
  trimMessageCount?: unknown
  summarizePercent?: unknown
  summarizeMessageCount?: unknown
  summarizeEveryNMessages?: unknown
  summaryModel?: string | null
  summaryTemperature?: number | null
  summaryRefreshStrategy?: unknown
  cachedSummary?: unknown
  lastSummarizedMessageId?: string | null
  postHistoryInstructions?: string | null
  /** An instant in `now()` ms; default now + SUMMARIZE_DEADLINE_SECONDS. Retries share one. */
  summarizeDeadline?: number | null
}

function summaryContent(text: string): string {
  return `${SUMMARY_PREFIX}\n${text}`
}

/**
 * Fit the history into `contextLimit` with the chat's strategy:
 * `remove_oldest` drops the oldest messages; `summarize` folds them into a
 * summary (reusing or extending a matching cached summary, refreshing it on
 * the "every N user turns" cadence) and falls back to a hard trim when
 * summarizing fails; `none` sends everything. Throws SummarizationError when
 * not even a hard trim fits.
 */
export async function applyContextTrimming(options: ApplyContextTrimmingOptions, deps: SummarizerDeps): Promise<ContextTrimResult> {
  const counter = deps.counter ?? heuristicTokenCounter
  const now = deps.now ?? Date.now
  throwIfAborted(deps.signal)

  const { model, systemPrompt, contextLimit: rawContextLimit } = options
  const contextLimit = rawContextLimit ?? null
  const userMessage = options.userMessage ?? null
  const lastSummarizedMessageId = options.lastSummarizedMessageId ?? null
  const summaryTemperature = options.summaryTemperature ?? null

  // Untrusted input: non-dict entries are dropped, a non-dict cache ignored.
  const messageHistory: Entry[] = Array.isArray(options.messageHistory)
    ? (options.messageHistory as unknown[]).filter(isDict)
    : []
  const cachedSummary: Entry | null = isDict(options.cachedSummary) ? options.cachedSummary : null

  const normalizedStrategy = normalizeStrategy(options.strategy)
  let normalizedTrimTargetPercent = normalizeTrimTargetPercent(options.trimTargetPercent)
  const normalizedSummarizePercent = normalizeSummarizePercent(options.summarizePercent)
  let normalizedTrimMessageCount = normalizeMessageCount(options.trimMessageCount)
  const normalizedSummarizeMessageCount = normalizeMessageCount(options.summarizeMessageCount)
  const normalizedSummarizeEvery = normalizeMessageCount(options.summarizeEveryNMessages)
  const normalizedRefreshStrategy = normalizeSummaryRefreshStrategy(options.summaryRefreshStrategy)
  const effectiveSummaryModel = normalizedStrategy === 'summarize'
    ? (options.summaryModel || DEFAULT_SUMMARY_MODEL)
    : null
  let cacheMatches = false
  let cacheCovers = 0
  if (normalizedStrategy === 'summarize') {
    ;[cacheMatches, cacheCovers] = checkCachedSummaryMatch(messageHistory, cachedSummary, lastSummarizedMessageId)
    // Trim targets only apply to remove_oldest.
    normalizedTrimTargetPercent = null
    normalizedTrimMessageCount = null
  }
  if (normalizedTrimMessageCount !== null) normalizedTrimTargetPercent = null

  // Post-history instructions are a system message in the payload: count them
  // with the system prompt so every recount stays consistent.
  const countingSystemPrompt = options.postHistoryInstructions
    ? `${systemPrompt}\n\n${options.postHistoryInstructions}`
    : systemPrompt

  // Step 1: count the full (unsummarized) history.
  const [rawCounts, rawTotal] = getTokenCounts(counter, model, countingSystemPrompt, messageHistory, userMessage)

  let targetLimit: number | null = contextLimit
  if (targetLimit !== null) {
    // Reserve the per-message template overhead (long histories only).
    const counted = messageHistory.length + (userMessage === null ? 0 : 1)
    const allowance = templateOverheadTokens(counted)
    if (allowance) targetLimit = Math.max(1, targetLimit - allowance)
  }

  // Report the knob the chat is configured with (percent OR count).
  let reportedSummarizePercent: number | null = null
  if (normalizedStrategy === 'summarize' && normalizedSummarizeMessageCount === null) {
    reportedSummarizePercent = normalizedSummarizePercent
  }
  let reportedTrimTargetPercent: number | null = null
  if (normalizedStrategy === 'remove_oldest' && normalizedTrimMessageCount === null) {
    reportedTrimTargetPercent = normalizedTrimTargetPercent
  }
  const reportedSummarizeMessageCount = normalizedStrategy === 'summarize' ? normalizedSummarizeMessageCount : null
  const reportedTrimMessageCount = normalizedStrategy === 'remove_oldest' ? normalizedTrimMessageCount : null

  const systemPromptTokenCount = rawCounts && rawCounts.length && isInt(rawCounts[0]) ? rawCounts[0] : null

  const result: ContextTrimResult = {
    message_history: messageHistory as ChatMessage[],
    original_token_count: rawTotal,
    final_token_count: rawTotal,
    template_overhead_tokens: 0,
    system_prompt_token_count: systemPromptTokenCount,
    context_limit: contextLimit,
    target_token_limit: targetLimit,
    strategy: normalizedStrategy,
    trim_target_percent: reportedTrimTargetPercent,
    trim_message_count: reportedTrimMessageCount,
    summarize_percent: reportedSummarizePercent,
    summarize_message_count: reportedSummarizeMessageCount,
    trimmed: false,
    summary_used: false,
    summary_model: effectiveSummaryModel,
    summary_temperature: summaryTemperature,
    generated_summary: null,
    context_message_ids: [],
    summary_in_context: false,
    summary_failed: false,
    summary_failure_reason: null,
  }

  const hasUserMessage = userMessage !== null
  const finalize = (value: ContextTrimResult): ContextTrimResult => finalizeTrimResult(value, hasUserMessage)
  const setHistory = (history: Entry[]) => {
    result.message_history = history as ChatMessage[]
  }

  if (contextLimit === null || targetLimit === null || rawTotal === null) return finalize(result)
  if (normalizedStrategy === 'none') return finalize(result)
  if (!messageHistory.length) return finalize(result)

  const target: number = targetLimit
  const rawTotalValue: number = rawTotal
  const rawHistoryCounts = rawCounts && rawCounts.length ? rawCounts.slice(1, 1 + messageHistory.length) : []
  const requiresFit = rawTotalValue > target
  const autoSummarizeTriggered = normalizedStrategy === 'summarize'
    && shouldAutoSummarize(messageHistory, cachedSummary, normalizedSummarizeEvery, lastSummarizedMessageId)

  const resolveAdditionalSummaryCount = (messageCount: number): number => {
    if (messageCount <= 0) return 0
    if (normalizedSummarizeMessageCount !== null) {
      return Math.max(1, Math.min(pyRound(normalizedSummarizeMessageCount), messageCount))
    }
    const count = pyRound(messageCount * (normalizedSummarizePercent / 100))
    return Math.max(1, Math.min(count, messageCount))
  }

  const buildSummarizedHistory = (summaryText: string, recent: Entry[]): [Entry[], unknown[] | null, number | null] => {
    const summarizedHistory: Entry[] = [{ role: 'system', content: summaryContent(summaryText) }, ...recent]
    const [counts, total] = getTokenCounts(counter, model, countingSystemPrompt, summarizedHistory, userMessage)
    return [summarizedHistory, counts, total]
  }

  // Step 3: remove_oldest.
  if (normalizedStrategy === 'remove_oldest') {
    if (!requiresFit) return finalize(result)
    let trimCount = normalizedTrimMessageCount
    if (trimCount === null && normalizedTrimTargetPercent !== null) {
      trimCount = resolveTrimCount(messageHistory.length, normalizedTrimTargetPercent)
    }
    const [byCountHistory, byCountCounts, byCountTotal, trimmedByCount] = applyTrimMessageCount(
      messageHistory, rawHistoryCounts, rawTotalValue, trimCount,
    )
    const [trimmedHistory, finalTotal] = trimOldestMessages(byCountHistory, byCountCounts, byCountTotal, target)
    setHistory(trimmedHistory)
    result.final_token_count = finalTotal
    result.trimmed = !pyEqual(trimmedHistory, messageHistory) || trimmedByCount
    return finalize(result)
  }

  if (normalizedStrategy !== 'summarize') return finalize(result)

  // Step 3: summarize.
  const cacheAvailable = Boolean(cacheMatches && cachedSummary)
  if (!requiresFit && !autoSummarizeTriggered && !cacheAvailable) return finalize(result)

  const summaryModel = effectiveSummaryModel as string
  // One call/time budget for every summarizer invocation of this fit.
  const budget: SummarizerBudget = {
    llmCalls: MAX_SUMMARIZER_LLM_CALLS,
    deadline: options.summarizeDeadline ?? now() + SUMMARIZE_DEADLINE_SECONDS * 1000,
  }
  const summarize = (messages: Entry[], previousSummary: string | null) => summarizeMessages(
    messages, summaryModel, { previousSummary, temperature: summaryTemperature, budget }, deps,
  )

  /** Fold more of the oldest recent messages into the summary until the context fits (bounded). */
  const expandSummaryUntilFit = async (
    summaryText: string,
    recentMessages: Entry[],
    recentCounts: unknown[],
    summarizedIds: string[],
  ): Promise<[string, Entry[], unknown[] | null, number | null, string[]]> => {
    let currentSummary = summaryText
    let currentRecent = [...recentMessages]
    let currentRecentCounts = [...recentCounts]
    const currentIds = [...summarizedIds]
    let [summarizedHistory, summarizedCounts, summarizedTotal] = buildSummarizedHistory(currentSummary, currentRecent)
    let rounds = 0
    let previousTotal: number | null = null
    while (summarizedTotal !== null && summarizedCounts !== null && summarizedTotal > target && currentRecent.length) {
      if (rounds >= MAX_EXPANSION_ROUNDS) {
        throw new SummarizationError(
          `Context summarization did not converge within ${MAX_EXPANSION_ROUNDS} expansion rounds; falling back to hard trim.`,
        )
      }
      if (previousTotal !== null) {
        const progress = previousTotal - summarizedTotal
        if (progress < previousTotal * MIN_EXPANSION_PROGRESS_RATIO) {
          const least = Math.trunc(MIN_EXPANSION_PROGRESS_RATIO * 100)
          throw new SummarizationError(
            `Context summarization stalled — last expansion shrank context by <${least}%; falling back to hard trim.`,
          )
        }
      }
      previousTotal = summarizedTotal
      rounds += 1

      const additionalCount = Math.max(
        resolveAdditionalSummaryCount(currentRecent.length),
        messagesNeededToFit(currentRecentCounts, summarizedTotal, target),
      )
      if (additionalCount <= 0) break

      const [expanded, covered] = await summarize(currentRecent.slice(0, additionalCount), currentSummary)
      if (!expanded) {
        throw new SummarizationError(
          'Context summarization failed after multiple attempts. Try resending, reducing conversation length, or adjusting context settings.',
        )
      }
      currentSummary = expanded
      for (const message of covered) if (pyTruthy(message.id)) currentIds.push(message.id as string)
      // The covered messages are a prefix; anything a shrunk input left out stays recent.
      currentRecent = currentRecent.slice(covered.length)
      currentRecentCounts = currentRecentCounts.slice(covered.length)
      ;[summarizedHistory, summarizedCounts, summarizedTotal] = buildSummarizedHistory(currentSummary, currentRecent)
    }
    return [currentSummary, summarizedHistory, summarizedCounts, summarizedTotal, currentIds]
  }

  /**
   * When summarizing can't make progress, drop the oldest messages instead
   * (keeping an applied cached summary as a protected prefix).
   */
  const hardTrimFallback = (
    reason: string,
    { sourceHistory = null, protectedPrefixCount = 0, preserveSummaryUsed = false }: {
      sourceHistory?: Entry[] | null
      protectedPrefixCount?: number
      preserveSummaryUsed?: boolean
    } = {},
  ): ContextTrimResult => {
    const historyToTrim = sourceHistory ?? messageHistory
    const outcome = emergencyHardTrim(counter, model, countingSystemPrompt, historyToTrim, userMessage, target, protectedPrefixCount)
    if (outcome === null) throw new SummarizationError(reason)
    const [trimmedHistory, , trimmedTotal] = outcome
    if (trimmedTotal > target) throw new SummarizationError(reason)
    setHistory(trimmedHistory)
    result.final_token_count = trimmedTotal
    result.trimmed = true
    result.summary_used = Boolean(preserveSummaryUsed && protectedPrefixCount > 0)
    // The model context is the hard-trimmed history; a summary generated just
    // before is not in it.
    result.generated_summary = null
    const finalized = finalize(result)
    if (!finalized.summary_in_context) {
      finalized.summary_failed = true
      finalized.summary_failure_reason = reason
    }
    return finalized
  }

  let workingHistory: Entry[] = messageHistory
  let cachedSummaryApplied = false
  let cachedSummaryIds: string[] = []
  const cache = cachedSummary as Entry

  // Both refresh strategies reuse a matching cached summary until it needs a
  // refresh; they differ in how the refresh is built.
  if (cacheAvailable) {
    workingHistory = [{ role: 'system', content: summaryContent(cache.text as string) }, ...messageHistory.slice(cacheCovers)]
    cachedSummaryApplied = true
    cachedSummaryIds = cache.message_ids as string[]
    result.summary_used = true
  }

  let workingCounts: unknown[] | null
  let workingTotal: number | null
  if (pyEqual(workingHistory, messageHistory)) {
    ;[workingCounts, workingTotal] = [rawCounts, rawTotal]
  } else {
    ;[workingCounts, workingTotal] = getTokenCounts(counter, model, countingSystemPrompt, workingHistory, userMessage)
  }
  if (workingTotal === null || workingCounts === null) {
    setHistory(workingHistory)
    result.final_token_count = workingTotal
    result.trimmed = !pyEqual(workingHistory, messageHistory)
    return finalize(result)
  }
  let workingTotalValue: number = workingTotal

  let historyCounts = workingCounts.length ? workingCounts.slice(1, 1 + workingHistory.length) : []

  if (cachedSummaryApplied && !autoSummarizeTriggered && workingTotalValue <= target) {
    setHistory(workingHistory)
    result.final_token_count = workingTotalValue
    result.trimmed = !pyEqual(workingHistory, messageHistory)
    return finalize(result)
  }

  // A full refresh rebuilds from the start of the history; the matching
  // cached summary stays the fallback if the rebuild fails.
  let fullRefreshFallback: [Entry[], number] | null = null
  if (cachedSummaryApplied && normalizedRefreshStrategy === 'full') {
    fullRefreshFallback = [workingHistory, workingTotalValue]
    workingHistory = messageHistory
    workingTotalValue = rawTotalValue
    historyCounts = rawHistoryCounts
    cachedSummaryApplied = false
    result.summary_used = false
  }

  // A cached summary applied: summarize additional messages into it.
  if (cachedSummaryApplied) {
    const remaining = workingHistory.slice(1)
    const summarizeCount = Math.max(
      resolveSummarizeCount(remaining.length, normalizedSummarizePercent, normalizedSummarizeMessageCount),
      messagesNeededToFit(historyCounts.slice(1), workingTotalValue, target),
    )
    const cachedFallback = (reason: string) => hardTrimFallback(reason, {
      sourceHistory: workingHistory, protectedPrefixCount: 1, preserveSummaryUsed: true,
    })
    if (summarizeCount <= 0) {
      if (workingTotalValue > target) {
        return cachedFallback('Context exceeds limit but no messages are eligible for summarization.')
      }
      setHistory(workingHistory)
      result.final_token_count = workingTotalValue
      result.trimmed = !pyEqual(workingHistory, messageHistory)
      return finalize(result)
    }

    const [summaryText, coveredMessages] = await summarize(remaining.slice(0, summarizeCount), cache.text as string)
    if (!summaryText) {
      if (workingTotalValue > target) return cachedFallback('Context summarization failed after multiple attempts.')
      setHistory(workingHistory)
      result.final_token_count = workingTotalValue
      result.trimmed = !pyEqual(workingHistory, messageHistory)
      return finalize(result)
    }

    // Only messages whose content reached the accepted summary are covered.
    const recentMessages = remaining.slice(coveredMessages.length)
    const recentCounts = historyCounts.length ? historyCounts.slice(1 + coveredMessages.length) : []
    const summarizedIds = coveredMessages.filter((message) => pyTruthy(message.id)).map((message) => message.id as string)
    let expanded: [string, Entry[], unknown[] | null, number | null, string[]]
    try {
      expanded = await expandSummaryUntilFit(summaryText, recentMessages, recentCounts, [...cachedSummaryIds, ...summarizedIds])
    } catch (error) {
      if (error instanceof SummarizationError) return cachedFallback(error.message)
      throw error
    }
    const [finalSummary, summarizedHistory, summarizedCounts, summarizedTotal, combinedIds] = expanded
    if (combinedIds.length) result.generated_summary = { text: finalSummary, message_ids: combinedIds }
    result.summary_used = true

    if (summarizedTotal === null || summarizedCounts === null) {
      setHistory(summarizedHistory)
      result.final_token_count = summarizedTotal
      result.trimmed = true
      return finalize(result)
    }
    if (summarizedTotal > target) return cachedFallback('Context still exceeds limit after summarization.')
    setHistory(summarizedHistory)
    result.final_token_count = summarizedTotal
    result.trimmed = true
    return finalize(result)
  }

  // No cached summary applied: generate one, seeded with an old cached
  // summary (e.g. from a sibling branch) so its details carry over.
  const seedSummaryText = cachedSummary && typeof cachedSummary.text === 'string' && cachedSummary.text
    ? cachedSummary.text
    : null

  const freshSummaryFailed = (reason: string): ContextTrimResult => {
    if (fullRefreshFallback === null) {
      if (workingTotalValue > target) return hardTrimFallback(reason)
      // The cadence fired, the summarizer produced nothing and the context
      // still fits: unchanged, with the failure flagged.
      result.summary_failed = true
      result.summary_failure_reason = reason
      return finalize(result)
    }
    const [cachedHistory, cachedTotal] = fullRefreshFallback
    if (cachedTotal > target) {
      return hardTrimFallback(reason, { sourceHistory: cachedHistory, protectedPrefixCount: 1, preserveSummaryUsed: true })
    }
    // The rebuild failed but the cached summary still fits: keep it.
    setHistory(cachedHistory)
    result.final_token_count = cachedTotal
    result.trimmed = !pyEqual(cachedHistory, messageHistory)
    result.summary_used = true
    result.generated_summary = null
    result.summary_failed = true
    result.summary_failure_reason = reason
    return finalize(result)
  }

  const summarizeCount = Math.max(
    resolveSummarizeCount(workingHistory.length, normalizedSummarizePercent, normalizedSummarizeMessageCount),
    messagesNeededToFit(historyCounts, workingTotalValue, target),
  )
  if (summarizeCount <= 0) {
    if (workingTotalValue > target) {
      return freshSummaryFailed('Context exceeds limit but no messages are eligible for summarization.')
    }
    return finalize(result)
  }

  const [summaryText, coveredMessages] = await summarize(workingHistory.slice(0, summarizeCount), seedSummaryText)
  const recentMessages = workingHistory.slice(coveredMessages.length)
  const recentCounts = historyCounts.length ? historyCounts.slice(coveredMessages.length) : []
  const summarizedIds = coveredMessages.filter((message) => pyTruthy(message.id)).map((message) => message.id as string)

  if (!summaryText) return freshSummaryFailed('Context summarization failed after multiple attempts.')

  let expanded: [string, Entry[], unknown[] | null, number | null, string[]]
  try {
    expanded = await expandSummaryUntilFit(summaryText, recentMessages, recentCounts, summarizedIds)
  } catch (error) {
    if (error instanceof SummarizationError) return freshSummaryFailed(error.message)
    throw error
  }
  const [finalSummary, summarizedHistory, summarizedCounts, summarizedTotal, finalIds] = expanded
  if (finalIds.length) result.generated_summary = { text: finalSummary, message_ids: finalIds }
  result.summary_used = true

  if (summarizedTotal === null || summarizedCounts === null) {
    setHistory(summarizedHistory)
    result.final_token_count = summarizedTotal
    result.trimmed = true
    return finalize(result)
  }
  if (summarizedTotal > target) return freshSummaryFailed('Context still exceeds limit after summarization.')
  setHistory(summarizedHistory)
  result.final_token_count = summarizedTotal
  result.trimmed = true
  return finalize(result)
}

export interface ManualSummaryResult {
  generated_summary: GeneratedSummary
  /** Messages this call newly folded into the summary. */
  summarized_count: number
  /** Messages the summarizer had to leave out (they stay in context verbatim). */
  unsummarized_count: number
  summary_model: string
}

export interface SummarizeNowCoreOptions {
  messageHistory: unknown
  summaryModel?: string | null
  summaryTemperature?: number | null
  summaryRefreshStrategy?: unknown
  cachedSummary?: unknown
  lastSummarizedMessageId?: string | null
}

/** Test seam: replaces `summarizeMessages`. */
export type SummarizeMessagesImpl = typeof summarizeMessages

/**
 * "Summarize now", independent of the context budget and the cadence: folds
 * every message before the latest user turn into the summary (a matching
 * cached summary is extended, or rebuilt from the start seeded with it for
 * "full"). Further passes fold in what a shrunk pass left out, until the
 * shared call/time budget runs out.
 *
 * Throws NothingToSummarizeError when the cached summary already covers
 * everything before the latest user turn, and SummarizationError when the
 * summarizer produced nothing.
 */
export async function summarizeNowCore(
  options: SummarizeNowCoreOptions,
  deps: SummarizerDeps,
  summarizeImpl: SummarizeMessagesImpl = summarizeMessages,
): Promise<ManualSummaryResult> {
  const now = deps.now ?? Date.now
  throwIfAborted(deps.signal)
  const history: Entry[] = Array.isArray(options.messageHistory)
    ? (options.messageHistory as unknown[]).filter(isDict)
    : []
  const cachedSummary: Entry | null = isDict(options.cachedSummary) ? options.cachedSummary : null
  const model = options.summaryModel || DEFAULT_SUMMARY_MODEL
  const end = protectedTailStart(history)
  if (end <= 0) throw new NothingToSummarizeError('There are no earlier messages to summarize yet.')

  const [cacheMatches, cacheCovers] = checkCachedSummaryMatch(history, cachedSummary, options.lastSummarizedMessageId ?? null)
  if (cacheMatches && cacheCovers >= end) {
    throw new NothingToSummarizeError('Everything before your latest message is already summarized.')
  }

  let cachedText: string | null = cachedSummary ? (cachedSummary.text as string | null | undefined) ?? null : null
  if (typeof cachedText !== 'string' || !cachedText) cachedText = null

  let start: number
  let summaryText: string | null
  let coveredIds: string[]
  if (cacheMatches && normalizeSummaryRefreshStrategy(options.summaryRefreshStrategy) === 'incremental') {
    start = cacheCovers
    summaryText = cachedText
    coveredIds = [...((cachedSummary as Entry).message_ids as string[])]
  } else {
    // Fresh build (no matching cache, or "full"): from the start, seeded with
    // any previous summary.
    start = 0
    summaryText = null
    coveredIds = []
  }

  const budget: SummarizerBudget = {
    llmCalls: MAX_SUMMARIZER_LLM_CALLS,
    deadline: now() + SUMMARIZE_DEADLINE_SECONDS * 1000,
  }
  let previousSummary = summaryText || cachedText
  let position = start
  while (position < end) {
    const [text, covered] = await summarizeImpl(
      history.slice(position, end),
      model,
      { previousSummary, temperature: options.summaryTemperature ?? null, budget },
      deps,
    )
    if (!text || !covered.length) break
    summaryText = text
    previousSummary = text
    for (const message of covered) if (pyTruthy(message.id)) coveredIds.push(message.id as string)
    position += covered.length
  }

  if (position === start || !summaryText) {
    throw new SummarizationError(
      'Summarization failed. Try again, or pick a different Summary Model in the chat\'s context settings.',
    )
  }

  return {
    generated_summary: { text: summaryText, message_ids: coveredIds },
    summarized_count: position - start,
    unsummarized_count: end - position,
    summary_model: model,
  }
}
