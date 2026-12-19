/**
 * Shared frontend types for the chat engine.
 */

import type { MessageExtras } from './message-payload'
import type { ThemeMode } from './theme'

/** A per-message context trim/summary event (persisted with the message). */
export interface ContextEvent {
  original_tokens?: number | null
  final_tokens?: number | null
  /** A new summary was generated on this turn (not merely present). */
  summary_used?: boolean
  trimmed?: boolean
  strategy?: string
  /** Summarization was attempted and failed; any trim was a hard trim. */
  summary_failed?: boolean
}

/**
 * A decrypted chat message. `content` is the message text (reasoning inline
 * as `<think>…</think>`); `attachments`, `images`, `citations` and `tools`
 * are the rest of the structured payload (lib/message-payload.ts). All of
 * it lives inside the message's ciphertext.
 */
export interface Message extends MessageExtras {
  id: string
  chatId: string
  content: string
  sender: 'user' | 'assistant'
  timestamp: string
  isEdited?: boolean
  /** Tree structure: the server-side parent (kept even when the parent isn't loaded). */
  parent_message_id?: string
  /** There are alternative versions at this point. */
  has_siblings?: boolean
  /** Server-reported descendant flag (rerolls / tree endpoints). */
  has_children?: boolean
  /** Not the original at this branch point. */
  is_fork?: boolean
  /** Server-reported ciphertext length, to size not-yet-loaded placeholders. */
  content_length?: number
  /** The model that generated an assistant message. */
  model?: string
  context_event?: ContextEvent
}

export type ContextTrimStrategy = 'remove_oldest' | 'summarize' | 'none'
export type SummaryRefreshStrategy = 'incremental' | 'full'

/** Saved sampling values for one model. A missing key means "default". */
export interface ModelSamplingPreset {
  temperature?: number
  max_tokens?: number
  top_p?: number
  top_k?: number
  min_p?: number
  repetition_penalty?: number
  frequency_penalty?: number
  presence_penalty?: number
}

export interface MultiModelConfigEntry {
  modelId: string
  requests: number
}

/**
 * Per-chat model/sampling/context settings (`chats.model_settings`), and
 * the same shape for the user's `default_model_settings`.
 */
export interface ChatModelSettings {
  model?: string | null
  temperature?: number | null
  max_tokens?: number | null
  top_p?: number | null
  top_k?: number | null
  min_p?: number | null
  repetition_penalty?: number | null
  frequency_penalty?: number | null
  presence_penalty?: number | null
  context_max_tokens?: number | null
  context_trim_strategy?: ContextTrimStrategy | null
  context_trim_target_percent?: number | null
  context_trim_message_count?: number | null
  context_summarize_percent?: number | null
  context_summarize_message_count?: number | null
  context_summarize_every_n_messages?: number | null
  context_summary_model?: string | null
  context_summary_temperature?: number | null
  context_summary_refresh_strategy?: SummaryRefreshStrategy | null
  reasoning_enabled?: boolean | null
  strip_reasoning_from_history?: boolean | null
  use_primary_model_for_rerolls?: boolean | null
  discard_original_on_reroll?: boolean | null
  multi_model_enabled?: boolean | null
  primary_model_requests?: number | null
  multi_model_config?: MultiModelConfigEntry[] | null
}

/** The user-level context-trim defaults (`context_defaults` in user settings). */
export interface ContextDefaults {
  strategy?: ContextTrimStrategy | null
  trim_percent?: number | null
  summarize_every_n_messages?: number | null
  [key: string]: unknown
}

export type { ThemeMode }
export type MessageWidth = 'normal' | 'wide' | 'full'

/** Appearance settings (`chat_ui_settings` in user settings). */
export interface ChatUISettings {
  theme?: ThemeMode
  /** Message text size in px. */
  font_size?: number
  message_width?: MessageWidth
  disable_auto_scroll?: boolean
  /** Hide the "Messages trimmed (N tokens -> M tokens)" notice. */
  hide_trim_notices?: boolean
  /** Side the per-message action cluster sits on. */
  action_buttons_side?: 'right' | 'left'
  /** Show reasoning panels expanded by default. */
  expand_reasoning?: boolean
  /** Enter sends (shift+enter newline) when true; ctrl/cmd+enter when false. */
  enter_to_send?: boolean
}

export const DEFAULT_CHAT_UI_SETTINGS: Required<ChatUISettings> = {
  theme: 'system',
  font_size: 15,
  message_width: 'normal',
  disable_auto_scroll: false,
  hide_trim_notices: false,
  action_buttons_side: 'right',
  expand_reasoning: false,
  enter_to_send: true,
}

/** Context stats from the last send (`last_context_stats`, no summary text persisted). */
export interface ChatContextStats {
  original_tokens?: number | null
  final_tokens?: number | null
  system_prompt_tokens?: number | null
  context_limit?: number | null
  target_limit?: number | null
  model_context_limit?: number | null
  context_max_tokens?: number | null
  strategy?: string
  trim_target_percent?: number | null
  trim_message_count?: number | null
  summarize_percent?: number | null
  summarize_message_count?: number | null
  trimmed?: boolean
  /** A summary is in play in the composed context (incl. cached reuse). */
  summary_used?: boolean
  summary_model?: string | null
  generated_summary?: { text: string; message_ids: string[] } | null
  context_message_ids?: string[]
  summary_in_context?: boolean
  summary_failed?: boolean
  summary_failure_reason?: string | null
}

/**
 * A chat. The `title` and `system_prompt` fields are the decrypted
 * plaintext, held in memory only; the `*_encrypted` fields are what the
 * server stores.
 */
export interface Chat {
  id: string
  /** Decrypted title (memory only). Null when untitled, locked or undecryptable. */
  title: string | null
  title_encrypted?: string | null
  title_iv?: string | null
  title_enc_version?: number | null
  model_settings?: ChatModelSettings | null
  active_message_id?: string | null
  parent_chat_id?: string | null
  fork_message_id?: string | null
  created_at?: string | null
  updated_at?: string | null
  last_activity?: string | null
  /** Decrypted preview of the last message (memory only). */
  lastMessage?: string
  cached_summary_encrypted?: string | null
  cached_summary_iv?: string | null
  cached_summary_salt?: string | null
  cached_summary_message_ids?: string[] | null
  cached_summary_enc_version?: number | null
  last_context_stats?: ChatContextStats | null
  system_prompt_encrypted?: string | null
  system_prompt_iv?: string | null
  system_prompt_enc_version?: number | null
  /** Decrypted per-chat system prompt (memory only); undefined until loaded. */
  system_prompt?: string | null
}

/** A model from `GET /models`. Every model is billed to the user's Chutes balance. */
export interface ModelInfo {
  id: string
  name?: string
  context_length?: number | null
  max_output_length?: number | null
  supports_reasoning?: boolean
  supported_sampling_parameters?: string[]
  input_modalities?: string[]
  output_modalities?: string[]
  /** Catalog feature flags (e.g. `tools`, `reasoning`, `structured_outputs`). */
  supported_features?: string[]
  /** The catalog says the model can call tools (web search, image generation). */
  supports_tools?: boolean
  confidential_compute?: boolean
  /** USD per 1M tokens. */
  pricing?: { prompt?: number; completion?: number }
}

/** The model accepts image input (OpenAI `image_url` content parts). */
export function modelSupportsImages(model: Pick<ModelInfo, 'input_modalities'> | null | undefined): boolean {
  return Boolean(model?.input_modalities?.includes('image'))
}

const TOOL_FEATURES = new Set(['tools', 'tool_calling', 'tool_use', 'function_calling'])

/** The catalog says the model can call tools (`supports_tools`, or a tools feature flag). */
export function modelSupportsTools(model: Pick<ModelInfo, 'supports_tools' | 'supported_features'> | null | undefined): boolean {
  if (!model) return false
  if (model.supports_tools === true) return true
  return Boolean(model.supported_features?.some((feature) => TOOL_FEATURES.has(feature)))
}
