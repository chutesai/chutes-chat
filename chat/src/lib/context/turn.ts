/**
 * Turn preparation in the browser: what `/messages/send` does on the server
 * before streaming a reply, and the logic of `/messages/summarize`.
 */

import type { SummarizeChatNowResponse } from '../api'
import type { ChatContextStats } from '../types'
import { computeContextLimit, computeGenerationMaxTokens } from './context-budget'
import { capImageParts, historyHasImages } from './content-parts'
import { buildGenerationMessages, stripReasoningFromHistory } from './generation-messages'
import { isDict, pyStrip } from './py'
import type { TokenCounter } from './tokens'
import {
  applyContextTrimming,
  DEFAULT_SUMMARY_MODEL,
  NothingToSummarizeError,
  normalizeStrategy,
  SUMMARIZE_DEADLINE_SECONDS,
  SummarizationError,
  summarizeNowCore,
  throwIfAborted,
  type ContextTrimResult,
  type SummarizerDeps,
} from './trimming'
import { lengthOrGuess, type ChatMessage, type ContextTrimSettings, type Entry, type ModelFacts, type SummaryCall } from './types'

/** The server's default chat model. */
const DEFAULT_CHAT_MODEL = 'Qwen/Qwen3.6-27B-TEE'

/** The history holds images and the catalog says the model takes none (the server's 422). */
export class ImagesNotAcceptedError extends Error {
  readonly model: string

  constructor(model: string) {
    super(`${model} doesn't accept images. Pick a model with image input, or remove the images.`)
    this.name = 'ImagesNotAcceptedError'
    this.model = model
  }
}

/** A refusal of "Summarize now" with the server's status (400 / 409) and sentence. */
export class SummarizeNowRefused extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'SummarizeNowRefused'
    this.status = status
  }
}

/**
 * Client history roles are untrusted: anything outside user/assistant becomes
 * 'user' (the content stays, the privileged framing goes). Non-object entries
 * are dropped. Runs before trimming, which may then add its own system summary.
 */
export function coerceHistoryRoles(messageHistory: unknown): Entry[] {
  if (!Array.isArray(messageHistory)) return []
  const coerced: Entry[] = []
  for (const entry of messageHistory) {
    if (!isDict(entry)) continue
    coerced.push(entry.role === 'user' || entry.role === 'assistant' ? entry : { ...entry, role: 'user' })
  }
  return coerced
}

/**
 * Run `tryTrim` at 100% / 80% / 60% of `contextLimit`, throwing
 * SummarizationError only when every attempt hits it.
 */
export async function trimWithSummarizationRetries<T>(
  tryTrim: (attemptedLimit: number) => Promise<T>,
  contextLimit: number,
): Promise<T> {
  let lastError: SummarizationError | null = null
  for (const factor of [1.0, 0.8, 0.6]) {
    const attemptedLimit = Math.max(1, Math.trunc(contextLimit * factor))
    try {
      return await tryTrim(attemptedLimit)
    } catch (error) {
      if (!(error instanceof SummarizationError)) throw error
      lastError = error
    }
  }
  throw lastError ?? new SummarizationError('Failed to fit chat into context window')
}

/** The ten context-trim keys, as stored in `chat.model_settings` and the user's defaults. */
export const CONTEXT_SETTING_KEYS = [
  'context_trim_strategy',
  'context_trim_target_percent',
  'context_trim_message_count',
  'context_summarize_percent',
  'context_summarize_message_count',
  'context_summarize_every_n_messages',
  'context_summary_model',
  'context_summary_temperature',
  'context_summary_refresh_strategy',
  'context_max_tokens',
] as const

function present(value: unknown): unknown {
  return value === undefined ? null : value
}

/**
 * A key from the user's `context_defaults`: the full key
 * (`context_trim_strategy`) or the short form without `context_`
 * (`trim_strategy`; also `strategy` and `trim_percent`).
 */
export function contextDefault(defaults: unknown, key: string): unknown {
  if (!isDict(defaults)) return null
  let value = present(defaults[key])
  if (value === null) {
    value = present(defaults[key.slice('context_'.length)])
    if (value === null && key === 'context_trim_strategy') value = present(defaults.strategy)
    if (value === null && key === 'context_trim_target_percent') value = present(defaults.trim_percent)
  }
  return value
}

/**
 * The chat's context-trim settings: the chat's own `model_settings`, else the
 * user's `context_defaults`, else the user's `default_model_settings`.
 * Missing keys are null.
 */
export function resolveContextTrimSettings(
  chatModelSettings: unknown,
  contextDefaults: unknown,
  defaultModelSettings: unknown,
): ContextTrimSettings {
  const chat = isDict(chatModelSettings) ? chatModelSettings : {}
  const user = isDict(defaultModelSettings) ? defaultModelSettings : {}
  const resolved: Record<string, unknown> = {}
  for (const key of CONTEXT_SETTING_KEYS) {
    let value = present(chat[key])
    if (value === null) value = contextDefault(contextDefaults, key)
    if (value === null) value = present(user[key])
    resolved[key] = value
  }
  return resolved as ContextTrimSettings
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** The date line the system prompt starts with (UTC). */
export function dateLine(now: Date | number = Date.now()): string {
  const date = typeof now === 'number' ? new Date(now) : now
  return `Current date: ${WEEKDAYS[date.getUTCDay()]}, ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()} (UTC).`
}

/** The system prompt sent to the model: the date line, then the browser-composed prompt. */
export function composeSystemPrompt(clientSystemPrompt: string | null | undefined, now: Date | number = Date.now()): string {
  const line = dateLine(now)
  const clientPrompt = pyStrip(clientSystemPrompt || '')
  return clientPrompt ? `${line}\n\n${clientPrompt}` : line
}

export interface PrepareTurnInput {
  model: string
  /** Custom instructions + chat system prompt, composed in the browser (the date line is added here). */
  systemPrompt: string | null | undefined
  /** SendHistoryEntry[] (chat/src/lib/send-history.ts); the pending user turn may be its last entry. */
  messageHistory: unknown[]
  userMessage: string
  continueFinalMessage: boolean
  requestedMaxTokens: number
  /** CachedSummary (chat/src/lib/api.ts), untrusted shape. */
  cachedSummary?: unknown
  settings: ContextTrimSettings
  facts: (model: string) => ModelFacts
  summarize: SummaryCall
  /** Errors from `summarize` for which this is true (e.g. billing refusals) propagate unchanged. */
  isPassThroughError?: (error: unknown) => boolean
  /** Epoch milliseconds (deadlines and the date line). Default `Date.now`. */
  now?: () => number
  signal?: AbortSignal
  /** Token counts; default the 4-chars/token heuristic production uses. */
  counter?: TokenCounter
}

export interface PreparedTurn {
  /** The request messages (system prompt with date line, fitted history, user turn). The caller applies `normalizeSystemMessages` and `stripPrivatePartFields` before sending. */
  messages: ChatMessage[]
  /** The reply's `max_tokens`; null = send none ("Unlimited" where what fits is unknown). */
  effectiveMaxTokens: number | null
  /** The server's `context_stats`, same keys. */
  contextStats: ChatContextStats
  fittedHistory: ChatMessage[]
}

function contextStatsFrom(
  trim: ContextTrimResult,
  modelContextLimit: number,
  contextMaxTokens: number | null,
): ChatContextStats {
  return {
    original_tokens: trim.original_token_count,
    final_tokens: trim.final_token_count,
    system_prompt_tokens: trim.system_prompt_token_count,
    context_limit: trim.context_limit,
    target_limit: trim.target_token_limit,
    model_context_limit: modelContextLimit,
    context_max_tokens: contextMaxTokens,
    strategy: trim.strategy,
    trim_target_percent: trim.trim_target_percent,
    trim_message_count: trim.trim_message_count,
    summarize_percent: trim.summarize_percent,
    summarize_message_count: trim.summarize_message_count,
    trimmed: trim.trimmed,
    summary_used: trim.summary_used,
    summary_model: trim.summary_model,
    generated_summary: trim.generated_summary,
    context_message_ids: trim.context_message_ids,
    summary_in_context: trim.summary_in_context,
    summary_failed: trim.summary_failed ?? false,
    summary_failure_reason: trim.summary_failure_reason,
  }
}

/**
 * Fit the history into the model's window and build the request, as the
 * server does before streaming a reply: role coercion, the image cap, the
 * images refusal, reasoning stripped for models without a reasoning channel,
 * the context budget, trimming/summarizing with retries at 100/80/60%, the
 * reply's `max_tokens`, and the request messages.
 *
 * Throws ImagesNotAcceptedError, SummarizationError (the server's
 * `summarization_failed` event), pass-through errors from `summarize`, and
 * the signal's reason on abort.
 */
export async function prepareTurn(input: PrepareTurnInput): Promise<PreparedTurn> {
  const now = input.now ?? Date.now
  throwIfAborted(input.signal)
  const model = input.model || DEFAULT_CHAT_MODEL
  const settings: ContextTrimSettings = input.settings ?? {}

  // Roles constrained to user/assistant; at most the newest four images.
  let messageHistory = capImageParts(coerceHistoryRoles(input.messageHistory))
  const userMessage = input.userMessage ?? ''
  const systemPrompt = composeSystemPrompt(input.systemPrompt, now())

  const isContinue = Boolean(input.continueFinalMessage)
  // A trailing user entry with content parts IS the pending user turn.
  const last = messageHistory[messageHistory.length - 1]
  const shouldAppendUser = !isContinue && (
    !last
    || last.role !== 'user'
    || (last.content !== userMessage && !Array.isArray(last.content))
  )

  const facts = input.facts(model)
  if (historyHasImages(messageHistory) && facts.acceptsImages === false) throw new ImagesNotAcceptedError(model)

  const modelContextLimit = lengthOrGuess(facts.contextLength)
  const modelMaxOutput = lengthOrGuess(facts.maxOutputLength)
  const supportsReasoning = facts.supportsReasoning
  if (!supportsReasoning) messageHistory = stripReasoningFromHistory(messageHistory, { keepFinal: isContinue })
  const contextMaxTokens = settings.context_max_tokens ?? null
  const requestedMaxTokens = input.requestedMaxTokens ?? 1024
  const contextLimit = computeContextLimit({
    modelContextLimit,
    modelMaxOutput,
    requestedMaxTokens,
    contextMaxTokens,
    modelKnown: facts.known,
  })
  const summaryModel = settings.context_summary_model || DEFAULT_SUMMARY_MODEL
  const pendingUser = shouldAppendUser ? userMessage : null

  const deps: SummarizerDeps = {
    summarize: input.summarize,
    facts: input.facts,
    counter: input.counter,
    isPassThroughError: input.isPassThroughError,
    now,
    signal: input.signal,
  }
  // One deadline for every retry, so a retry doesn't restart the clock.
  const summarizeDeadline = now() + SUMMARIZE_DEADLINE_SECONDS * 1000
  const trim = await trimWithSummarizationRetries((attemptedLimit) => applyContextTrimming({
    model,
    systemPrompt,
    messageHistory,
    userMessage: pendingUser,
    contextLimit: attemptedLimit,
    strategy: settings.context_trim_strategy,
    trimTargetPercent: settings.context_trim_target_percent,
    trimMessageCount: settings.context_trim_message_count,
    summarizePercent: settings.context_summarize_percent,
    summarizeMessageCount: settings.context_summarize_message_count,
    summarizeEveryNMessages: settings.context_summarize_every_n_messages,
    summaryModel,
    summaryTemperature: settings.context_summary_temperature ?? null,
    summaryRefreshStrategy: settings.context_summary_refresh_strategy,
    cachedSummary: input.cachedSummary,
    summarizeDeadline,
  }, deps), contextLimit)

  const fittedHistory = trim.message_history
  const effectiveMaxTokens = computeGenerationMaxTokens({
    modelContextLimit,
    modelMaxOutput,
    requestedMaxTokens,
    promptTokens: trim.final_token_count,
    promptOverheadTokens: trim.template_overhead_tokens ?? 0,
  })
  const messages = buildGenerationMessages({
    systemPrompt,
    messageHistory: fittedHistory,
    postHistoryInstructions: null,
    userMessage: pendingUser,
    continueFinalMessage: isContinue,
    splitReasoning: supportsReasoning,
  })

  return {
    messages,
    effectiveMaxTokens: effectiveMaxTokens === 0 ? null : effectiveMaxTokens,
    contextStats: contextStatsFrom(trim, modelContextLimit, contextMaxTokens),
    fittedHistory,
  }
}

export interface SummarizeNowInput {
  /** The decrypted active path, built like a send's history (no pending user message); every entry needs its id. */
  messageHistory: unknown[]
  cachedSummary?: unknown
  settings: ContextTrimSettings
  facts: (model: string) => ModelFacts
  summarize: SummaryCall
  isPassThroughError?: (error: unknown) => boolean
  now?: () => number
  signal?: AbortSignal
  counter?: TokenCounter
}

/**
 * "Summarize now": fold everything before the latest user turn into the chat
 * summary. Throws SummarizeNowRefused (400: not the Summarize strategy, or an
 * entry without its id; 409: duplicate ids, or nothing new to summarize),
 * SummarizationError (the server's 502), pass-through errors, or the signal's
 * reason on abort.
 */
export async function summarizeNow(input: SummarizeNowInput): Promise<SummarizeChatNowResponse> {
  const settings: ContextTrimSettings = input.settings ?? {}
  const summaryModel = settings.context_summary_model || DEFAULT_SUMMARY_MODEL
  if (normalizeStrategy(settings.context_trim_strategy) !== 'summarize') {
    throw new SummarizeNowRefused(400, 'Summarize now needs the Summarize context strategy (chat settings > Context).')
  }
  const messageHistory = coerceHistoryRoles(input.messageHistory)
  const ids = messageHistory.map((entry) => entry.id)
  if (!ids.length || !ids.every((id) => typeof id === 'string' && id)) {
    throw new SummarizeNowRefused(400, 'Every history entry needs its message id.')
  }
  if (new Set(ids).size !== ids.length) {
    throw new SummarizeNowRefused(409, 'This chat is out of sync. Please reload the app and try again.')
  }
  try {
    return await summarizeNowCore({
      messageHistory,
      summaryModel,
      summaryTemperature: settings.context_summary_temperature ?? null,
      summaryRefreshStrategy: settings.context_summary_refresh_strategy,
      cachedSummary: input.cachedSummary,
    }, {
      summarize: input.summarize,
      facts: input.facts,
      counter: input.counter,
      isPassThroughError: input.isPassThroughError,
      now: input.now,
      signal: input.signal,
    })
  } catch (error) {
    if (error instanceof NothingToSummarizeError) throw new SummarizeNowRefused(409, error.message)
    throw error
  }
}
