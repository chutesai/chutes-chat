import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useState } from 'react'
import { renderHook, act } from '@testing-library/react'
import * as api from '@/lib/api'
import { useModelSettings } from '@/lib/hooks/useModelSettings'
import { EncryptionService } from '@/lib/encryption'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { initMessageOperations, loadCachedSummary } from '@/lib/stores/messageOperations'
import type { Chat, ModelSamplingPreset } from '@/lib/types'

/**
 * Model-switch behavior of useModelSettings with per-model saved presets
 * (user.model_presets). The harness owns the state the preferences store holds
 * in the app and performs a switch the way the settings panel's model picker does:
 * inheritModelParams(target), then setSelectedModel(target).
 */

vi.mock('@/lib/api', () => ({
  updateChatModelSettings: vi.fn().mockResolvedValue({}),
}))

const QWEN = 'Qwen/Qwen3.6-27B-TEE'
const DEEPSEEK = 'deepseek-ai/DeepSeek-V3-0324'
const GLM = 'zai-org/GLM-4.6'

const noop = () => {}

interface HarnessProps {
  chatId: string
  presets?: Record<string, ModelSamplingPreset> | null
  showAlert?: (message: string, options?: { type?: 'error' | 'warning' | 'info'; title?: string }) => void
}

function useHarness({ chatId, presets, showAlert }: HarnessProps) {
  const [selectedModel, setSelectedModel] = useState(QWEN)
  // As if the open chat was loaded with QWEN at temperature 0.8.
  const [modelSamplingParams, setModelSamplingParams] = useState<Record<string, Record<string, any>>>({
    [QWEN]: { temperature: 0.8 },
  })
  const [modelManuallyAdjustedParams, setModelManuallyAdjustedParams] = useState<Record<string, Set<string>>>({
    [QWEN]: new Set(['temperature']),
  })

  const hook = useModelSettings({
    currentChat: { id: chatId } as Chat,
    setCurrentChat: noop,
    modelPresets: presets,
    showAlert,
    externalState: {
      selectedModel, setSelectedModel,
      availableModels: [], setAvailableModels: noop,
      modelSamplingParams, setModelSamplingParams,
      modelManuallyAdjustedParams, setModelManuallyAdjustedParams,
      reasoningEnabled: true, setReasoningEnabled: noop,
      stripReasoningFromHistory: true, setStripReasoningFromHistory: noop,
      usePrimaryModelForRerolls: true, setUsePrimaryModelForRerolls: noop,
      discardOriginalOnReroll: false, setDiscardOriginalOnReroll: noop,
      contextTrimStrategy: 'summarize', setContextTrimStrategy: noop,
      contextTrimTargetPercent: null, setContextTrimTargetPercent: noop,
      contextTrimMessageCount: null, setContextTrimMessageCount: noop,
      contextSummarizePercent: 50, setContextSummarizePercent: noop,
      contextSummarizeMessageCount: null, setContextSummarizeMessageCount: noop,
      contextSummarizeEveryNMessages: null, setContextSummarizeEveryNMessages: noop,
      contextMaxTokens: null, setContextMaxTokens: noop,
      contextSummaryModel: null, setContextSummaryModel: noop,
      contextSummaryTemperature: null, setContextSummaryTemperature: noop,
      contextSummaryRefreshStrategy: 'incremental', setContextSummaryRefreshStrategy: noop,
    },
  })

  const switchModel = (target: string) => {
    const params = hook.inheritModelParams(target)
    setSelectedModel(target)
    return params
  }

  // What applyChatModelSettings (lib/chat-settings.ts) does when a chat is
  // opened: the chat's persisted model and sampling values overwrite that
  // model's entry in memory.
  const loadChatSettings = (model: string, params: Record<string, any>) => {
    setSelectedModel(model)
    setModelSamplingParams(prev => ({ ...prev, [model]: params }))
    setModelManuallyAdjustedParams(prev => ({ ...prev, [model]: new Set(Object.keys(params)) }))
  }

  return { hook, switchModel, loadChatSettings }
}

function render(initialProps: HarnessProps) {
  return renderHook((props: HarnessProps) => useHarness(props), { initialProps })
}

function current(result: { current: ReturnType<typeof useHarness> }) {
  return {
    params: result.current.hook.getCurrentModelParams(),
    adjusted: [...result.current.hook.getCurrentModelAdjustedParams()].sort(),
  }
}

describe('useModelSettings model switching', () => {
  it('applies the saved preset, as adjusted values, when switching to that model', () => {
    const { result } = render({ chatId: 'chat-a', presets: { [DEEPSEEK]: { temperature: 0.6, max_tokens: 4096 } } })

    let returned: Record<string, any> = {}
    act(() => { returned = result.current.switchModel(DEEPSEEK) })

    // The returned params are what the panel persists to the chat.
    expect(returned).toEqual({ temperature: 0.6, max_tokens: 4096 })
    expect(current(result)).toEqual({
      params: { temperature: 0.6, max_tokens: 4096 },
      adjusted: ['max_tokens', 'temperature'],
    })
  })

  it("switching back restores the chat's own values, not the preset for that model", () => {
    const { result } = render({
      chatId: 'chat-a',
      presets: { [QWEN]: { temperature: 1.2 }, [DEEPSEEK]: { temperature: 0.6 } },
    })

    act(() => { result.current.switchModel(DEEPSEEK) })
    act(() => { result.current.hook.updateModelParam('temperature', 0.65) })
    act(() => { result.current.switchModel(QWEN) })
    expect(current(result)).toEqual({ params: { temperature: 0.8 }, adjusted: ['temperature'] })

    // ...and the tweak made on the other model in this chat is remembered too.
    act(() => { result.current.switchModel(DEEPSEEK) })
    expect(current(result).params).toEqual({ temperature: 0.65 })
  })

  it("the preset beats values another chat left in memory for that model", () => {
    const { result, rerender } = render({ chatId: 'chat-a', presets: { [DEEPSEEK]: { temperature: 0.6 } } })

    // chat-a ends up with its own DEEPSEEK values in memory.
    act(() => { result.current.switchModel(DEEPSEEK) })
    act(() => { result.current.hook.updateModelParam('temperature', 0.3) })
    act(() => { result.current.switchModel(QWEN) })

    // A different chat switches to DEEPSEEK: chat-a's 0.3 must not follow it.
    rerender({ chatId: 'chat-b', presets: { [DEEPSEEK]: { temperature: 0.6 } } })
    act(() => { result.current.switchModel(DEEPSEEK) })
    expect(current(result).params).toEqual({ temperature: 0.6 })
  })

  it("coming back to a chat does not mistake another chat's values for its own", () => {
    const presets = { [QWEN]: { temperature: 1.2 } }
    const { result, rerender } = render({ chatId: 'chat-a', presets })

    // chat-a moves from QWEN to DEEPSEEK, so it has "used" QWEN.
    act(() => { result.current.switchModel(DEEPSEEK) })

    // chat-b is on QWEN with its own values; opening it overwrites QWEN in memory.
    rerender({ chatId: 'chat-b', presets })
    act(() => { result.current.loadChatSettings(QWEN, { temperature: 0.2 }) })

    // Back in chat-a (persisted on DEEPSEEK): switching to QWEN must not
    // resurrect chat-b's 0.2 as if chat-a had set it.
    rerender({ chatId: 'chat-a', presets })
    act(() => { result.current.loadChatSettings(DEEPSEEK, { temperature: 0.8 }) })
    act(() => { result.current.switchModel(QWEN) })
    expect(current(result).params).toEqual({ temperature: 1.2 })
  })

  it('without a preset, still remembers a model across chats within the session', () => {
    const { result, rerender } = render({ chatId: 'chat-a', presets: null })

    act(() => { result.current.switchModel(DEEPSEEK) })
    act(() => { result.current.hook.updateModelParam('top_p', 0.9) })
    act(() => { result.current.switchModel(QWEN) })

    rerender({ chatId: 'chat-b', presets: null })
    act(() => { result.current.switchModel(DEEPSEEK) })
    expect(current(result).params).toEqual({ temperature: 0.8, top_p: 0.9 })
  })

  it('inherited values take effect immediately, as adjusted values', () => {
    // The inherit path records the adjusted keys with the values; without
    // them the values are saved to the chat yet shown and sent as defaults.
    const { result } = render({ chatId: 'chat-a', presets: null })

    act(() => { result.current.switchModel(GLM) })
    expect(current(result)).toEqual({ params: { temperature: 0.8 }, adjusted: ['temperature'] })
  })

  it('replaceModelParams resets params that are not part of the applied preset', () => {
    const { result } = render({ chatId: 'chat-a', presets: null })

    act(() => { result.current.hook.updateModelParam('top_k', 40) })
    act(() => { result.current.hook.replaceModelParams(QWEN, { temperature: 1.1 }) })
    expect(current(result)).toEqual({ params: { temperature: 1.1 }, adjusted: ['temperature'] })
  })
})

describe('useModelSettings saving', () => {
  const CACHED = { text: 'summary built with the old settings', message_ids: ['m1', 'm2'] }

  beforeEach(() => {
    vi.useFakeTimers()
    const store = useMessageGraphStore.getState()
    store.loadChat('chat-a', [])
    store.setCurrentChat({
      id: 'chat-a',
      title: null,
      cached_summary_encrypted: 'cipher',
      cached_summary_iv: 'iv',
      cached_summary_message_ids: CACHED.message_ids,
    } as Chat)
    store.setContext({ cachedSummary: CACHED })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function saveSummarizePercent(showAlert?: HarnessProps['showAlert']) {
    const { result } = render({ chatId: 'chat-a', presets: null, showAlert })
    act(() => { result.current.hook.updateContextSummarizePercent(80) })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  }

  it('drops the cached summary the server wiped, so the next send rebuilds it', async () => {
    // The decrypted copy in context.cachedSummary goes with every send, so
    // it is dropped when the server's copy is.
    vi.mocked(api.updateChatModelSettings).mockResolvedValueOnce({
      message: 'ok', model_settings: {}, cached_summary_cleared: true,
    })

    await saveSummarizePercent()

    const state = useMessageGraphStore.getState()
    expect(state.context.cachedSummary).toBeUndefined()
    expect(state.currentChat?.cached_summary_encrypted).toBeUndefined()
    expect(state.currentChat?.cached_summary_message_ids).toBeUndefined()
  })

  describe('while a summary load is still pending', () => {
    let decryptSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      initMessageOperations({
        getCredentials: () => ({ userId: 'u1' }),
      } as unknown as Parameters<typeof initMessageOperations>[0])
      decryptSpy = vi.spyOn(EncryptionService, 'decryptMessage').mockResolvedValue(CACHED.text)
      vi.mocked(api.updateChatModelSettings).mockResolvedValueOnce({
        message: 'ok', model_settings: {}, cached_summary_cleared: true,
      })
    })

    afterEach(() => {
      decryptSpy.mockRestore()
    })

    it("doesn't let an in-flight chat-summary decrypt restore what the change wiped", async () => {
      useMessageGraphStore.getState().setContext({ cachedSummary: undefined })
      let decrypted: (text: string) => void = () => {}
      decryptSpy.mockReturnValueOnce(new Promise<string>((resolve) => { decrypted = resolve }))
      const loading = loadCachedSummary({
        id: 'chat-a',
        cached_summary_encrypted: 'cipher',
        cached_summary_iv: 'iv',
        cached_summary_salt: '',
        cached_summary_message_ids: CACHED.message_ids,
        cached_summary_enc_version: 2,
      })

      await saveSummarizePercent()
      decrypted(CACHED.text)
      await loading

      expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
    })

    it('still loads the summary a later load finds', async () => {
      await saveSummarizePercent()
      await loadCachedSummary({
        id: 'chat-a',
        cached_summary_encrypted: 'new-cipher',
        cached_summary_iv: 'iv',
        cached_summary_message_ids: CACHED.message_ids,
        cached_summary_enc_version: 2,
      })
      expect(useMessageGraphStore.getState().context.cachedSummary).toEqual(CACHED)
    })
  })

  it('keeps the cached summary when the server kept it or does not say', async () => {
    vi.mocked(api.updateChatModelSettings).mockResolvedValueOnce({ message: 'ok', model_settings: {} })

    await saveSummarizePercent()

    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual(CACHED)
  })

  it('tells the user when a settings save fails instead of failing silently', async () => {
    const showAlert = vi.fn()
    vi.mocked(api.updateChatModelSettings).mockRejectedValueOnce(new Error('Failed to fetch'))

    await saveSummarizePercent(showAlert)

    expect(showAlert).toHaveBeenCalledTimes(1)
    const [message, options] = showAlert.mock.calls[0]
    expect(message).toContain("couldn't be saved")
    expect(message).toContain('Failed to fetch')
    // The server reads context settings from the saved chat, so the alert
    // must not claim an unsaved context change is in effect.
    expect(message).not.toContain('The change applies for now')
    expect(message).toContain('context and summary settings')
    expect(message).toContain('keep their saved values')
    expect(options).toMatchObject({ type: 'error' })
    // A failed save leaves the cached summary alone.
    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual(CACHED)
  })
})
