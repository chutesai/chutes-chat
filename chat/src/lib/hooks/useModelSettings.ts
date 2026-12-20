import { useCallback, useRef, useEffect } from 'react'
import * as api from '@/lib/api'
import { isIncognitoChatId } from '@/lib/incognito'
import { clearAllCachedSummaries } from '@/lib/stores/cachedSummaryState'
import { useChatListStore } from '@/lib/stores/chatListStore'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import type { Chat, ChatModelSettings, ContextTrimStrategy, ModelInfo, ModelSamplingPreset, SummaryRefreshStrategy } from '@/lib/types'
import { resolveModelSwitchParams } from '@/lib/utils/modelPresets'

/** The settings a chat's summary is made from (a change drops the summary). */
const SUMMARY_CONTENT_KEYS = [
  'context_summarize_percent',
  'context_summarize_message_count',
  'context_summary_model',
  'context_summary_temperature',
] as const

/**
 * Per-chat model / sampling / context settings with per-model presets. The
 * caller owns the state (here: preferencesStore) and passes it in as
 * `externalState`; changes are saved to the open chat with a 500ms debounce
 * (`PATCH /chats/{id}/model-settings`).
 */

// Default sampling values for display purposes
export const DEFAULT_SAMPLING_VALUES = {
  temperature: 1.0,
  max_tokens: 16384,
  top_p: 1.0,
  top_k: -1,
  repetition_penalty: 1.0,
  frequency_penalty: 0.0,
  presence_penalty: 0.0
}


interface UseModelSettingsOptions {
  currentChat: Chat | null
  setCurrentChat: (chatOrUpdater: Chat | null | ((prev: Chat | null) => Chat | null)) => void
  // The user's saved per-model sampling presets (user.model_presets)
  modelPresets?: Record<string, ModelSamplingPreset> | null
  // Surfaces a failed settings save; without it the change looks saved and
  // silently reverts on the next reload.
  showAlert?: (message: string, options?: { type?: 'error' | 'warning' | 'info'; title?: string }) => void
  externalState: {
    selectedModel: string
    setSelectedModel: (model: string) => void
    availableModels: ModelInfo[]
    setAvailableModels: (models: ModelInfo[]) => void
    modelSamplingParams: Record<string, Record<string, any>>
    setModelSamplingParams: (params: Record<string, Record<string, any>> | ((prev: Record<string, Record<string, any>>) => Record<string, Record<string, any>>)) => void
    modelManuallyAdjustedParams: Record<string, Set<string>>
    setModelManuallyAdjustedParams: (params: Record<string, Set<string>> | ((prev: Record<string, Set<string>>) => Record<string, Set<string>>)) => void
    reasoningEnabled: boolean
    setReasoningEnabled: (enabled: boolean) => void
    stripReasoningFromHistory: boolean
    setStripReasoningFromHistory: (enabled: boolean) => void
    usePrimaryModelForRerolls: boolean
    setUsePrimaryModelForRerolls: (enabled: boolean) => void
    discardOriginalOnReroll: boolean
    setDiscardOriginalOnReroll: (enabled: boolean) => void
    contextTrimStrategy: ContextTrimStrategy
    setContextTrimStrategy: (strategy: ContextTrimStrategy) => void
    contextTrimTargetPercent: number | null
    setContextTrimTargetPercent: (value: number | null) => void
    contextTrimMessageCount: number | null
    setContextTrimMessageCount: (value: number | null) => void
    contextSummarizePercent: number
    setContextSummarizePercent: (value: number) => void
    contextSummarizeMessageCount: number | null
    setContextSummarizeMessageCount: (value: number | null) => void
    contextSummarizeEveryNMessages: number | null
    setContextSummarizeEveryNMessages: (value: number | null) => void
    contextMaxTokens: number | null
    setContextMaxTokens: (value: number | null) => void
    contextSummaryModel: string | null
    setContextSummaryModel: (value: string | null) => void
    contextSummaryTemperature: number | null
    setContextSummaryTemperature: (value: number | null) => void
    contextSummaryRefreshStrategy: SummaryRefreshStrategy
    setContextSummaryRefreshStrategy: (value: SummaryRefreshStrategy) => void
  }
}

interface UseModelSettingsReturn {
  // State
  selectedModel: string
  setSelectedModel: (model: string) => void
  availableModels: ModelInfo[]
  setAvailableModels: (models: ModelInfo[]) => void
  modelSamplingParams: Record<string, Record<string, any>>
  setModelSamplingParams: (params: Record<string, Record<string, any>> | ((prev: Record<string, Record<string, any>>) => Record<string, Record<string, any>>)) => void
  modelManuallyAdjustedParams: Record<string, Set<string>>
  setModelManuallyAdjustedParams: (params: Record<string, Set<string>> | ((prev: Record<string, Set<string>>) => Record<string, Set<string>>)) => void
  reasoningEnabled: boolean
  setReasoningEnabled: (enabled: boolean) => void
  stripReasoningFromHistory: boolean
  setStripReasoningFromHistory: (enabled: boolean) => void
  usePrimaryModelForRerolls: boolean
  setUsePrimaryModelForRerolls: (enabled: boolean) => void
  discardOriginalOnReroll: boolean
  setDiscardOriginalOnReroll: (enabled: boolean) => void
  contextTrimStrategy: ContextTrimStrategy
  setContextTrimStrategy: (strategy: ContextTrimStrategy) => void
  contextTrimTargetPercent: number | null
  setContextTrimTargetPercent: (value: number | null) => void
  contextTrimMessageCount: number | null
  setContextTrimMessageCount: (value: number | null) => void
  contextSummarizePercent: number
  setContextSummarizePercent: (value: number) => void
  contextSummarizeMessageCount: number | null
  setContextSummarizeMessageCount: (value: number | null) => void
  contextSummarizeEveryNMessages: number | null
  setContextSummarizeEveryNMessages: (value: number | null) => void
  contextMaxTokens: number | null
  setContextMaxTokens: (value: number | null) => void
  contextSummaryModel: string | null
  setContextSummaryModel: (value: string | null) => void
  contextSummaryTemperature: number | null
  setContextSummaryTemperature: (value: number | null) => void
  contextSummaryRefreshStrategy: SummaryRefreshStrategy
  setContextSummaryRefreshStrategy: (value: SummaryRefreshStrategy) => void
  
  // Helper functions
  getCurrentModelParams: () => Record<string, any>
  getCurrentModelAdjustedParams: () => Set<string>
  updateModelParam: (param: string, value: any) => void
  resetModelParam: (param: string) => void
  buildCurrentModelSettings: (
    model: string,
    params: Record<string, any>,
    overrides?: {
      context_trim_strategy?: ContextTrimStrategy
      context_trim_target_percent?: number | null
      context_trim_message_count?: number | null
      context_summarize_percent?: number | null
      context_summarize_message_count?: number | null
      context_summarize_every_n_messages?: number | null
      context_max_tokens?: number | null
      context_summary_model?: string | null
      context_summary_temperature?: number | null
      context_summary_refresh_strategy?: SummaryRefreshStrategy | null
    }
  ) => any
  inheritModelParams: (targetModel: string) => Record<string, any>
  importModelParams: (targetModel: string, params: Record<string, any>) => void
  replaceModelParams: (targetModel: string, params: Record<string, any>) => void
  saveModelSettingsToChat: (settings: Record<string, any>) => void
  updateContextTrimStrategy: (strategy: ContextTrimStrategy) => void
  updateContextTrimTargetPercent: (value: number | null) => void
  updateContextTrimMessageCount: (value: number | null) => void
  updateContextSummarizePercent: (value: number) => void
  updateContextSummarizeMessageCount: (value: number | null) => void
  updateContextSummarizeEveryNMessages: (value: number | null) => void
  updateContextMaxTokens: (value: number | null) => void
  updateContextSummaryModel: (value: string | null) => void
  updateContextSummaryTemperature: (value: number | null) => void
  updateContextSummaryRefreshStrategy: (value: SummaryRefreshStrategy) => void
}

export function useModelSettings({
  currentChat,
  setCurrentChat,
  modelPresets,
  showAlert,
  externalState
}: UseModelSettingsOptions): UseModelSettingsReturn {
  const {
    selectedModel, setSelectedModel,
    availableModels, setAvailableModels,
    modelSamplingParams, setModelSamplingParams,
    modelManuallyAdjustedParams, setModelManuallyAdjustedParams,
    reasoningEnabled, setReasoningEnabled,
    stripReasoningFromHistory, setStripReasoningFromHistory,
    usePrimaryModelForRerolls, setUsePrimaryModelForRerolls,
    discardOriginalOnReroll, setDiscardOriginalOnReroll,
    contextTrimStrategy, setContextTrimStrategy,
    contextTrimTargetPercent, setContextTrimTargetPercent,
    contextTrimMessageCount, setContextTrimMessageCount,
    contextSummarizePercent, setContextSummarizePercent,
    contextSummarizeMessageCount, setContextSummarizeMessageCount,
    contextSummarizeEveryNMessages, setContextSummarizeEveryNMessages,
    contextMaxTokens, setContextMaxTokens,
    contextSummaryModel, setContextSummaryModel,
    contextSummaryTemperature, setContextSummaryTemperature,
    contextSummaryRefreshStrategy, setContextSummaryRefreshStrategy,
  } = externalState

  // Reference to save function (used by updateModelParam)
  const saveModelSettingsRef = useRef<((settings: Record<string, any>) => void) | null>(null)

  // Get current model's parameters
  const getCurrentModelParams = useCallback(() => {
    return modelSamplingParams[selectedModel] || {}
  }, [modelSamplingParams, selectedModel])

  // Get current model's manually adjusted parameters
  const getCurrentModelAdjustedParams = useCallback(() => {
    return modelManuallyAdjustedParams[selectedModel] || new Set<string>()
  }, [modelManuallyAdjustedParams, selectedModel])

  // Build model settings for saving
  const buildCurrentModelSettings = useCallback((
    model: string,
    params: Record<string, any>,
    overrides: {
      context_trim_strategy?: ContextTrimStrategy
      context_trim_target_percent?: number | null
      context_trim_message_count?: number | null
      context_summarize_percent?: number | null
      context_summarize_message_count?: number | null
      context_summarize_every_n_messages?: number | null
      context_max_tokens?: number | null
      context_summary_model?: string | null
      context_summary_temperature?: number | null
      context_summary_refresh_strategy?: SummaryRefreshStrategy | null
    } = {}
  ) => {
    const hasOverride = <K extends keyof typeof overrides>(key: K) => Object.prototype.hasOwnProperty.call(overrides, key)

    return {
      model,
      temperature: params.temperature ?? null,
      max_tokens: params.max_tokens ?? null,
      top_p: params.top_p ?? null,
      top_k: params.top_k ?? null,
      min_p: params.min_p ?? null,
      repetition_penalty: params.repetition_penalty ?? null,
      frequency_penalty: params.frequency_penalty ?? null,
      presence_penalty: params.presence_penalty ?? null,
      context_trim_strategy: hasOverride('context_trim_strategy') ? overrides.context_trim_strategy : (contextTrimStrategy ?? null),
      context_trim_target_percent: hasOverride('context_trim_target_percent') ? overrides.context_trim_target_percent : (contextTrimTargetPercent ?? null),
      context_trim_message_count: hasOverride('context_trim_message_count') ? overrides.context_trim_message_count : (contextTrimMessageCount ?? null),
      context_summarize_percent: hasOverride('context_summarize_percent') ? overrides.context_summarize_percent : (contextSummarizePercent ?? null),
      context_summarize_message_count: hasOverride('context_summarize_message_count') ? overrides.context_summarize_message_count : (contextSummarizeMessageCount ?? null),
      context_summarize_every_n_messages: hasOverride('context_summarize_every_n_messages') ? overrides.context_summarize_every_n_messages : (contextSummarizeEveryNMessages ?? null),
      context_max_tokens: hasOverride('context_max_tokens') ? overrides.context_max_tokens : (contextMaxTokens ?? null),
      context_summary_model: hasOverride('context_summary_model') ? overrides.context_summary_model : (contextSummaryModel ?? null),
      context_summary_temperature: hasOverride('context_summary_temperature') ? overrides.context_summary_temperature : (contextSummaryTemperature ?? null),
      context_summary_refresh_strategy: hasOverride('context_summary_refresh_strategy') ? overrides.context_summary_refresh_strategy : (contextSummaryRefreshStrategy ?? null),
      reasoning_enabled: reasoningEnabled,
      strip_reasoning_from_history: stripReasoningFromHistory,
      use_primary_model_for_rerolls: usePrimaryModelForRerolls,
      discard_original_on_reroll: discardOriginalOnReroll,
      multi_model_enabled: usePreferencesStore.getState().multiModelEnabled,
      primary_model_requests: usePreferencesStore.getState().primaryModelRequests,
      multi_model_config: usePreferencesStore.getState().multiModelConfig,
    }
  }, [
    contextTrimStrategy,
    contextTrimTargetPercent,
    contextTrimMessageCount,
    contextSummarizePercent,
    contextSummarizeMessageCount,
    contextSummarizeEveryNMessages,
    contextMaxTokens,
    contextSummaryModel,
    contextSummaryTemperature,
    contextSummaryRefreshStrategy,
    reasoningEnabled,
    stripReasoningFromHistory,
    usePrimaryModelForRerolls,
    discardOriginalOnReroll,
  ])

  // Models the open chat has been on since it was opened. modelSamplingParams
  // is keyed by model only and outlives chat switches, so this is what tells
  // "this chat's own values for the model" apart from another chat's leftovers.
  const usedModelsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    usedModelsRef.current = new Set()
  }, [currentChat?.id])

  // Sampling params for a chat that is being switched to `targetModel`
  // (precedence documented on resolveModelSwitchParams). Despite the name it
  // only inherits the current model's values as the last resort.
  const inheritModelParams = useCallback((targetModel: string): Record<string, any> => {
    const usedInThisChat = usedModelsRef.current
    // The model being left: its in-memory values are this chat's values.
    usedInThisChat.add(selectedModel)

    const resolution = resolveModelSwitchParams({
      targetModel,
      currentModel: selectedModel,
      samplingParams: modelSamplingParams,
      adjustedParams: modelManuallyAdjustedParams,
      usedInThisChat,
      presets: modelPresets,
    })
    usedInThisChat.add(targetModel)

    if (resolution.source === 'preset' || resolution.source === 'inherited') {
      // Record the adjusted keys along with the values: the sliders and the
      // send path only honor adjusted params, so values written without them
      // would be saved to the chat yet shown (and sent) as defaults.
      setModelSamplingParams(prev => ({ ...prev, [targetModel]: resolution.params }))
      setModelManuallyAdjustedParams(prev => ({ ...prev, [targetModel]: new Set(resolution.adjustedKeys) }))
    }
    return resolution.params
  }, [selectedModel, modelSamplingParams, modelManuallyAdjustedParams, modelPresets, setModelSamplingParams, setModelManuallyAdjustedParams])

  const importModelParams = useCallback((targetModel: string, params: Record<string, any>) => {
    setModelSamplingParams(prev => ({
      ...prev,
      [targetModel]: { ...prev[targetModel], ...params }
    }))
    const keys = Object.keys(params)
    if (keys.length > 0) {
      setModelManuallyAdjustedParams(prev => ({
        ...prev,
        [targetModel]: new Set([...(prev[targetModel] || []), ...keys])
      }))
    }
  }, [setModelSamplingParams, setModelManuallyAdjustedParams])

  // Unlike importModelParams (a merge), params missing from `params` go back
  // to their defaults — used to apply a saved preset as-is.
  const replaceModelParams = useCallback((targetModel: string, params: Record<string, any>) => {
    setModelSamplingParams(prev => ({ ...prev, [targetModel]: { ...params } }))
    setModelManuallyAdjustedParams(prev => ({ ...prev, [targetModel]: new Set(Object.keys(params)) }))
  }, [setModelSamplingParams, setModelManuallyAdjustedParams])

  // Update a model parameter
  const updateModelParam = useCallback((param: string, value: any) => {
    setModelSamplingParams(prev => ({
      ...prev,
      [selectedModel]: { ...prev[selectedModel], [param]: value }
    }))
    if (saveModelSettingsRef.current) {
      saveModelSettingsRef.current(buildCurrentModelSettings(selectedModel, { ...(modelSamplingParams[selectedModel] || {}), [param]: value }))
    }
    setModelManuallyAdjustedParams(prev => {
      const newAdjusted = {
        ...prev,
        [selectedModel]: new Set(prev[selectedModel]).add(param)
      }
      return newAdjusted
    })
  }, [selectedModel, modelSamplingParams, setModelSamplingParams, setModelManuallyAdjustedParams, buildCurrentModelSettings])

  // Reset a model parameter
  const resetModelParam = useCallback((param: string) => {
    setModelSamplingParams(prev => {
      const currentParams = { ...prev[selectedModel] }
      delete currentParams[param]
      return { ...prev, [selectedModel]: currentParams }
    })
    const resetParams = { ...(modelSamplingParams[selectedModel] || {}) }
    delete resetParams[param]
    if (saveModelSettingsRef.current) {
      saveModelSettingsRef.current(buildCurrentModelSettings(selectedModel, resetParams))
    }
    setModelManuallyAdjustedParams(prev => {
      const adjustedSet = new Set(prev[selectedModel])
      adjustedSet.delete(param)
      const newAdjusted = { ...prev, [selectedModel]: adjustedSet }
      return newAdjusted
    })
  }, [selectedModel, modelSamplingParams, setModelSamplingParams, setModelManuallyAdjustedParams, buildCurrentModelSettings])

  const updateContextTrimStrategy = useCallback((strategy: ContextTrimStrategy) => {
    setContextTrimStrategy(strategy)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_trim_strategy: strategy })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextTrimStrategy])

  const updateContextTrimTargetPercent = useCallback((value: number | null) => {
    setContextTrimTargetPercent(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, {
          context_trim_target_percent: value,
          context_trim_message_count: null,
        })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextTrimTargetPercent])

  const updateContextTrimMessageCount = useCallback((value: number | null) => {
    setContextTrimMessageCount(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, {
          context_trim_message_count: value,
          context_trim_target_percent: value === null ? contextTrimTargetPercent : null,
        })
      )
    }
  }, [buildCurrentModelSettings, contextTrimTargetPercent, modelSamplingParams, selectedModel, setContextTrimMessageCount])

  const updateContextSummarizePercent = useCallback((value: number) => {
    setContextSummarizePercent(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, {
          context_summarize_percent: value,
          context_summarize_message_count: null,
        })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextSummarizePercent])

  const updateContextSummarizeMessageCount = useCallback((value: number | null) => {
    setContextSummarizeMessageCount(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, {
          context_summarize_message_count: value,
          context_summarize_percent: value === null ? contextSummarizePercent : null,
        })
      )
    }
  }, [buildCurrentModelSettings, contextSummarizePercent, modelSamplingParams, selectedModel, setContextSummarizeMessageCount])

  const updateContextSummarizeEveryNMessages = useCallback((value: number | null) => {
    setContextSummarizeEveryNMessages(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_summarize_every_n_messages: value })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextSummarizeEveryNMessages])

  const updateContextMaxTokens = useCallback((value: number | null) => {
    setContextMaxTokens(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_max_tokens: value })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextMaxTokens])

  const updateContextSummaryModel = useCallback((value: string | null) => {
    setContextSummaryModel(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_summary_model: value })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextSummaryModel])

  const updateContextSummaryTemperature = useCallback((value: number | null) => {
    setContextSummaryTemperature(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_summary_temperature: value })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextSummaryTemperature])

  const updateContextSummaryRefreshStrategy = useCallback((value: SummaryRefreshStrategy) => {
    setContextSummaryRefreshStrategy(value)
    if (saveModelSettingsRef.current) {
      const currentParams = modelSamplingParams[selectedModel] || {}
      saveModelSettingsRef.current(
        buildCurrentModelSettings(selectedModel, currentParams, { context_summary_refresh_strategy: value })
      )
    }
  }, [buildCurrentModelSettings, modelSamplingParams, selectedModel, setContextSummaryRefreshStrategy])

  // Debounced save of model settings to current chat
  const saveModelSettingsTimerRef = useRef<NodeJS.Timeout | null>(null)
  const saveModelSettingsToChat = useCallback((settings: Record<string, any>) => {
    if (!currentChat?.id) return
    const chatId = currentChat.id
    // An incognito chat's settings live on the open chat only; its sends carry them. A change to what its summary
    // is made from drops the summary, as the server does for a stored chat.
    if (isIncognitoChatId(chatId)) {
      const mergedSettings = settings as ChatModelSettings
      const previous = currentChat.model_settings ?? {}
      const summaryChanged = SUMMARY_CONTENT_KEYS.some((key) => (previous[key] ?? null) !== (mergedSettings[key] ?? null))
      setCurrentChat(prev => prev?.id === chatId ? { ...prev, model_settings: mergedSettings } : prev)
      if (useMessageGraphStore.getState().currentChat?.id === chatId) {
        useMessageGraphStore.getState().updateCurrentChat({ model_settings: mergedSettings })
      }
      if (summaryChanged) clearAllCachedSummaries(chatId)
      return
    }
    
    if (saveModelSettingsTimerRef.current) {
      clearTimeout(saveModelSettingsTimerRef.current)
    }
    
    saveModelSettingsTimerRef.current = setTimeout(async () => {
      try {
        // The PATCH replaces the whole model_settings object; this hook
        // builds every key it owns.
        const mergedSettings = settings as ChatModelSettings
        const result = await api.updateChatModelSettings(chatId, mergedSettings)
        // Update local chat state - only if the chat is still the same one
        setCurrentChat(prev => prev?.id === chatId ? { ...prev, model_settings: mergedSettings } : prev)
        useChatListStore.getState().updateChat(chatId, { model_settings: mergedSettings })
        if (useMessageGraphStore.getState().currentChat?.id === chatId) {
          useMessageGraphStore.getState().updateCurrentChat({ model_settings: mergedSettings })
        }
        // A summary-content change wiped the server's cached summary; drop
        // the client's copy too so the next send rebuilds it.
        if (result?.cached_summary_cleared) clearAllCachedSummaries(chatId)
      } catch (error) {
        console.error('Failed to save model settings:', error)
        const detail = error instanceof Error && error.message ? ` (${error.message})` : ''
        // Sends carry the model and its sampling values, so those apply
        // right away. The server reads the context and summary settings from
        // the saved chat, so those don't change until a save succeeds.
        showAlert?.(
          `Your AI settings couldn't be saved${detail}. Model and sampling changes apply until you reload, ` +
            'but context and summary settings (Max Context Tokens, trimming, summarization) keep their saved ' +
            'values until a save succeeds. Change the setting again to retry.',
          { type: 'error', title: 'Settings not saved' },
        )
      }
    }, 500) // Debounce 500ms
  }, [currentChat?.id, currentChat?.model_settings, setCurrentChat, showAlert])

  useEffect(() => {
    return () => {
      if (saveModelSettingsTimerRef.current) {
        clearTimeout(saveModelSettingsTimerRef.current)
      }
    }
  }, [])

  // Update the ref for updateModelParam to use
  useEffect(() => {
    saveModelSettingsRef.current = saveModelSettingsToChat
  }, [saveModelSettingsToChat])

  return {
    // State
    selectedModel,
    setSelectedModel,
    availableModels,
    setAvailableModels,
    modelSamplingParams,
    setModelSamplingParams,
    modelManuallyAdjustedParams,
    setModelManuallyAdjustedParams,
    reasoningEnabled,
    setReasoningEnabled,
    stripReasoningFromHistory,
    setStripReasoningFromHistory,
    usePrimaryModelForRerolls,
    setUsePrimaryModelForRerolls,
    discardOriginalOnReroll,
    setDiscardOriginalOnReroll,
    contextTrimStrategy,
    setContextTrimStrategy,
    contextTrimTargetPercent,
    setContextTrimTargetPercent,
    contextTrimMessageCount,
    setContextTrimMessageCount,
    contextSummarizePercent,
    setContextSummarizePercent,
    contextSummarizeMessageCount,
    setContextSummarizeMessageCount,
    contextSummarizeEveryNMessages,
    setContextSummarizeEveryNMessages,
    contextMaxTokens,
    setContextMaxTokens,
    contextSummaryModel,
    setContextSummaryModel,
    contextSummaryTemperature,
    setContextSummaryTemperature,
    contextSummaryRefreshStrategy,
    setContextSummaryRefreshStrategy,
    
    // Helper functions
    getCurrentModelParams,
    getCurrentModelAdjustedParams,
    updateModelParam,
    resetModelParam,
    inheritModelParams,
    importModelParams,
    replaceModelParams,
    buildCurrentModelSettings,
    saveModelSettingsToChat,
    updateContextTrimStrategy,
    updateContextTrimTargetPercent,
    updateContextTrimMessageCount,
    updateContextSummarizePercent,
    updateContextSummarizeMessageCount,
    updateContextSummarizeEveryNMessages,
    updateContextMaxTokens,
    updateContextSummaryModel,
    updateContextSummaryTemperature,
    updateContextSummaryRefreshStrategy,
  }
}
