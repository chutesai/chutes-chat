import type { ChatModelSettings, ContextDefaults, ContextTrimStrategy, SummaryRefreshStrategy } from '@/lib/types'
import { DEFAULT_CHAT_MODEL } from '@/lib/model-fallback'
import { usePreferencesStore, type PreferencesState } from '@/lib/stores/preferencesStore'
import { extractSamplingParams } from '@/lib/utils/modelPresets'
import type { ModelSamplingPreset } from '@/lib/types'

/**
 * Moving per-chat model settings in and out of the preferences store.
 *
 * Opening a chat applies its `model_settings`; keys it doesn't set fall back
 * to the user's `default_model_settings`, then (for context trimming) the
 * user's `context_defaults`, then the app defaults. A new chat is created
 * with a snapshot of the current preferences.
 */

const TRIM_STRATEGIES: ContextTrimStrategy[] = ['remove_oldest', 'summarize', 'none']
const REFRESH_STRATEGIES: SummaryRefreshStrategy[] = ['incremental', 'full']

function pick<T>(...values: Array<T | null | undefined>): T | undefined {
  for (const value of values) {
    if (value !== null && value !== undefined) return value
  }
  return undefined
}

export function applyChatModelSettings(
  chatSettings: ChatModelSettings | null | undefined,
  defaults: ChatModelSettings | null | undefined,
  contextDefaults: ContextDefaults | null | undefined,
  presets?: Record<string, ModelSamplingPreset> | null,
): void {
  const ms = chatSettings ?? {}
  const df = defaults ?? {}
  const prefs = usePreferencesStore.getState()
  const model = pick(ms.model, df.model) ?? DEFAULT_CHAT_MODEL

  // Sampling: the chat's own values; a chat that never set any starts from
  // the user's saved preset for the model, else their default settings.
  const own = extractSamplingParams(ms as Record<string, unknown>)
  const fallback = own.adjustedKeys.length > 0
    ? own
    : presets?.[model]
      ? extractSamplingParams(presets[model] as Record<string, unknown>)
      : extractSamplingParams(df as Record<string, unknown>)

  const trimStrategy = pick(ms.context_trim_strategy, df.context_trim_strategy, contextDefaults?.strategy)
  const refresh = pick(ms.context_summary_refresh_strategy, df.context_summary_refresh_strategy)

  prefs.set({
    selectedModel: model,
    modelSamplingParams: { ...prefs.modelSamplingParams, [model]: fallback.params },
    modelManuallyAdjustedParams: { ...prefs.modelManuallyAdjustedParams, [model]: new Set(fallback.adjustedKeys) },
    reasoningEnabled: pick(ms.reasoning_enabled, df.reasoning_enabled) ?? true,
    stripReasoningFromHistory: pick(ms.strip_reasoning_from_history, df.strip_reasoning_from_history) ?? true,
    usePrimaryModelForRerolls: pick(ms.use_primary_model_for_rerolls, df.use_primary_model_for_rerolls) ?? true,
    discardOriginalOnReroll: pick(ms.discard_original_on_reroll, df.discard_original_on_reroll) ?? false,
    multiModelEnabled: pick(ms.multi_model_enabled, df.multi_model_enabled) ?? false,
    primaryModelRequests: pick(ms.primary_model_requests, df.primary_model_requests) ?? 1,
    multiModelConfig: pick(ms.multi_model_config, df.multi_model_config) ?? [],
    contextTrimStrategy: trimStrategy && TRIM_STRATEGIES.includes(trimStrategy) ? trimStrategy : 'summarize',
    contextTrimTargetPercent: pick(ms.context_trim_target_percent, df.context_trim_target_percent, contextDefaults?.trim_percent) ?? null,
    contextTrimMessageCount: pick(ms.context_trim_message_count, df.context_trim_message_count) ?? null,
    contextSummarizePercent: pick(ms.context_summarize_percent, df.context_summarize_percent) ?? 50,
    contextSummarizeMessageCount: pick(ms.context_summarize_message_count, df.context_summarize_message_count) ?? null,
    contextSummarizeEveryNMessages: pick(
      ms.context_summarize_every_n_messages, df.context_summarize_every_n_messages, contextDefaults?.summarize_every_n_messages,
    ) ?? null,
    contextMaxTokens: pick(ms.context_max_tokens, df.context_max_tokens) ?? null,
    contextSummaryModel: pick(ms.context_summary_model, df.context_summary_model) ?? null,
    contextSummaryTemperature: pick(ms.context_summary_temperature, df.context_summary_temperature) ?? null,
    contextSummaryRefreshStrategy: refresh && REFRESH_STRATEGIES.includes(refresh) ? refresh : 'incremental',
  })
}

/** The model settings a new chat (or "save as my default") gets from the current preferences. */
export function snapshotModelSettings(prefs: PreferencesState = usePreferencesStore.getState()): ChatModelSettings {
  const model = prefs.selectedModel
  const params = prefs.modelSamplingParams[model] ?? {}
  const adjusted = prefs.modelManuallyAdjustedParams[model] ?? new Set<string>()
  const value = (key: string) => (adjusted.has(key) && typeof params[key] === 'number' ? params[key] as number : null)
  return {
    model,
    temperature: value('temperature'),
    max_tokens: value('max_tokens'),
    top_p: value('top_p'),
    top_k: value('top_k'),
    min_p: value('min_p'),
    repetition_penalty: value('repetition_penalty'),
    frequency_penalty: value('frequency_penalty'),
    presence_penalty: value('presence_penalty'),
    context_trim_strategy: prefs.contextTrimStrategy,
    context_trim_target_percent: prefs.contextTrimTargetPercent,
    context_trim_message_count: prefs.contextTrimMessageCount,
    context_summarize_percent: prefs.contextSummarizePercent,
    context_summarize_message_count: prefs.contextSummarizeMessageCount,
    context_summarize_every_n_messages: prefs.contextSummarizeEveryNMessages,
    context_max_tokens: prefs.contextMaxTokens,
    context_summary_model: prefs.contextSummaryModel,
    context_summary_temperature: prefs.contextSummaryTemperature,
    context_summary_refresh_strategy: prefs.contextSummaryRefreshStrategy,
    reasoning_enabled: prefs.reasoningEnabled,
    strip_reasoning_from_history: prefs.stripReasoningFromHistory,
    use_primary_model_for_rerolls: prefs.usePrimaryModelForRerolls,
    discard_original_on_reroll: prefs.discardOriginalOnReroll,
    multi_model_enabled: prefs.multiModelEnabled,
    primary_model_requests: prefs.primaryModelRequests,
    multi_model_config: prefs.multiModelConfig,
  }
}
