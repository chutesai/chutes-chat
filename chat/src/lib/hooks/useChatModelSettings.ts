import { useMemo } from 'react'
import type { Chat } from '@/lib/types'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { usePreferencesStore, type PreferencesState } from '@/lib/stores/preferencesStore'
import { useUserSettingsStore } from '@/lib/stores/userSettingsStore'
import { useModelSettings } from './useModelSettings'

type Updater<T> = T | ((prev: T) => T)

function resolve<T>(updater: Updater<T>, prev: T): T {
  return typeof updater === 'function' ? (updater as (p: T) => T)(prev) : updater
}

/**
 * `useModelSettings` wired to the preferences store and the open chat.
 * Changes save to the open chat with a 500ms debounce.
 */
export function useChatModelSettings(showAlert?: (message: string, options?: { type?: 'error' | 'warning' | 'info'; title?: string }) => void) {
  const prefs = usePreferencesStore()
  const currentChat = useMessageGraphStore((s) => s.currentChat)
  const modelPresets = useUserSettingsStore((s) => s.modelPresets)

  const externalState = useMemo(() => {
    const set = (updates: Partial<PreferencesState>) => usePreferencesStore.getState().set(updates)
    return {
      selectedModel: prefs.selectedModel,
      setSelectedModel: (model: string) => set({ selectedModel: model }),
      availableModels: prefs.availableModels,
      setAvailableModels: (models: PreferencesState['availableModels']) => set({ availableModels: models }),
      modelSamplingParams: prefs.modelSamplingParams,
      setModelSamplingParams: (u: Updater<PreferencesState['modelSamplingParams']>) =>
        set({ modelSamplingParams: resolve(u, usePreferencesStore.getState().modelSamplingParams) }),
      modelManuallyAdjustedParams: prefs.modelManuallyAdjustedParams,
      setModelManuallyAdjustedParams: (u: Updater<PreferencesState['modelManuallyAdjustedParams']>) =>
        set({ modelManuallyAdjustedParams: resolve(u, usePreferencesStore.getState().modelManuallyAdjustedParams) }),
      reasoningEnabled: prefs.reasoningEnabled,
      setReasoningEnabled: (v: boolean) => set({ reasoningEnabled: v }),
      stripReasoningFromHistory: prefs.stripReasoningFromHistory,
      setStripReasoningFromHistory: (v: boolean) => set({ stripReasoningFromHistory: v }),
      usePrimaryModelForRerolls: prefs.usePrimaryModelForRerolls,
      setUsePrimaryModelForRerolls: (v: boolean) => set({ usePrimaryModelForRerolls: v }),
      discardOriginalOnReroll: prefs.discardOriginalOnReroll,
      setDiscardOriginalOnReroll: (v: boolean) => set({ discardOriginalOnReroll: v }),
      contextTrimStrategy: prefs.contextTrimStrategy,
      setContextTrimStrategy: (v: PreferencesState['contextTrimStrategy']) => set({ contextTrimStrategy: v }),
      contextTrimTargetPercent: prefs.contextTrimTargetPercent,
      setContextTrimTargetPercent: (v: number | null) => set({ contextTrimTargetPercent: v }),
      contextTrimMessageCount: prefs.contextTrimMessageCount,
      setContextTrimMessageCount: (v: number | null) => set({ contextTrimMessageCount: v }),
      contextSummarizePercent: prefs.contextSummarizePercent,
      setContextSummarizePercent: (v: number) => set({ contextSummarizePercent: v }),
      contextSummarizeMessageCount: prefs.contextSummarizeMessageCount,
      setContextSummarizeMessageCount: (v: number | null) => set({ contextSummarizeMessageCount: v }),
      contextSummarizeEveryNMessages: prefs.contextSummarizeEveryNMessages,
      setContextSummarizeEveryNMessages: (v: number | null) => set({ contextSummarizeEveryNMessages: v }),
      contextMaxTokens: prefs.contextMaxTokens,
      setContextMaxTokens: (v: number | null) => set({ contextMaxTokens: v }),
      contextSummaryModel: prefs.contextSummaryModel,
      setContextSummaryModel: (v: string | null) => set({ contextSummaryModel: v }),
      contextSummaryTemperature: prefs.contextSummaryTemperature,
      setContextSummaryTemperature: (v: number | null) => set({ contextSummaryTemperature: v }),
      contextSummaryRefreshStrategy: prefs.contextSummaryRefreshStrategy,
      setContextSummaryRefreshStrategy: (v: PreferencesState['contextSummaryRefreshStrategy']) => set({ contextSummaryRefreshStrategy: v }),
    }
  }, [prefs])

  return useModelSettings({
    currentChat,
    setCurrentChat: (updater: Chat | null | ((prev: Chat | null) => Chat | null)) => {
      const graph = useMessageGraphStore.getState()
      const next = typeof updater === 'function' ? updater(graph.currentChat) : updater
      if (next && graph.currentChat?.id === next.id) graph.updateCurrentChat(next)
    },
    modelPresets,
    showAlert,
    externalState,
  })
}
