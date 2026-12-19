import type { ModelInfo } from '../types'

/** An OpenAI-style chat entry: `content` is a string or content parts; `id`, `reasoning_content` etc. ride along. */
export type ChatMessage = { role: string; content: unknown; [key: string]: unknown }

/** A history entry before validation (untrusted shape). */
export type Entry = Record<string, unknown>

/** The chat's context-trim settings (the ten `CONTEXT_SETTING_KEYS`). */
export interface ContextTrimSettings {
  context_trim_strategy?: string | null
  context_trim_target_percent?: number | null
  context_trim_message_count?: number | null
  context_summarize_percent?: number | null
  context_summarize_message_count?: number | null
  context_summarize_every_n_messages?: number | null
  context_summary_model?: string | null
  context_summary_temperature?: number | null
  context_summary_refresh_strategy?: string | null
  context_max_tokens?: number | null
}

/**
 * What the catalog says about a model: context window, output cap, reasoning
 * support, whether it is a catalog model, and image input. A null length
 * means "not published" and reads as the 16384 guess.
 */
export interface ModelFacts {
  contextLength: number | null
  maxOutputLength: number | null
  supportsReasoning: boolean
  known: boolean
  acceptsImages: boolean | null
}

/** One summarizer request. */
export interface SummaryRequest {
  model: string
  messages: ChatMessage[]
  temperature?: number | null
  maxTokens?: number | null
  responseFormat?: Record<string, unknown> | null
}

/**
 * A summarizer answer with its finish reason. `finishReason: 'length'` (the
 * output hit `maxTokens`) makes the summarizer shrink its input and retry.
 */
export interface SummaryAnswer {
  text: string
  finishReason?: string | null
}

/**
 * One non-stream model call; resolves to the answer's text (no reasoning), or
 * to `{ text, finishReason }`, and rejects on failure. A rejection whose
 * `status` (or `response.status`) is 400 shrinks the input before the retry.
 */
export type SummaryCall = (request: SummaryRequest, signal?: AbortSignal) => Promise<string | SummaryAnswer>

/** The server's context window / output cap for a model the catalog doesn't describe. */
export const UNKNOWN_MODEL_CONTEXT_LENGTH = 16384

/**
 * Model facts for a catalog entry (`GET /models`), or for a model not in the
 * catalog (`undefined`): a 16384 window and output cap, no reasoning, not
 * known, image input unknown.
 *
 * The catalog always publishes a context length, so an entry without one (the
 * server's offline fallback list) counts as not known.
 */
export function modelFactsFrom(info: ModelInfo | undefined | null): ModelFacts {
  if (!info) {
    return {
      contextLength: UNKNOWN_MODEL_CONTEXT_LENGTH,
      maxOutputLength: UNKNOWN_MODEL_CONTEXT_LENGTH,
      supportsReasoning: false,
      known: false,
      acceptsImages: null,
    }
  }
  const published = typeof info.context_length === 'number' && info.context_length > 0
  const contextLength = published ? (info.context_length as number) : UNKNOWN_MODEL_CONTEXT_LENGTH
  const maxOutputLength = typeof info.max_output_length === 'number' && info.max_output_length > 0
    ? info.max_output_length
    : Math.min(contextLength, UNKNOWN_MODEL_CONTEXT_LENGTH)
  const modalities = info.input_modalities ?? []
  return {
    contextLength,
    maxOutputLength,
    supportsReasoning: Boolean(info.supports_reasoning ?? info.supported_features?.includes('reasoning')),
    known: published,
    acceptsImages: modalities.length ? modalities.includes('image') : null,
  }
}

/** A window or output cap (null: the 16384 guess). */
export function lengthOrGuess(value: number | null | undefined): number {
  return typeof value === 'number' ? value : UNKNOWN_MODEL_CONTEXT_LENGTH
}
