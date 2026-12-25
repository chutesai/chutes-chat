import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/hooks/useModelUtilization', () => ({
  useModelUtilization: () => new Map(),
  getUtilizationClass: () => '',
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  updateChatModelSettings: vi.fn(async () => ({})),
  getChutesBalance: vi.fn(async () => ({ connected: true, balance_usd: 3, top_up_url: 'https://chutes.ai/top-up' })),
}))

vi.mock('@/lib/stores/userSettingsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/stores/userSettingsStore')>()),
  saveCustomInstructions: vi.fn(async () => undefined),
  savePlainUserSettings: vi.fn(async () => undefined),
}))

vi.mock('@/lib/chat-actions', () => ({
  saveChatSystemPrompt: vi.fn(async () => undefined),
}))

import * as api from '@/lib/api'
import { saveChatSystemPrompt } from '@/lib/chat-actions'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { saveCustomInstructions, savePlainUserSettings, useUserSettingsStore } from '@/lib/stores/userSettingsStore'
import type { ModelInfo } from '@/lib/types'
import { DialogProvider } from '@/components/dialogs'
import { ChatSettingsPanel, supportedSamplingKeys } from './chat-settings-panel'

const CREDS = { userId: 'user-1' }
const MODELS: ModelInfo[] = [
  { id: 'm-a', supported_sampling_parameters: ['temperature'], pricing: { prompt: 0.5, completion: 1 } },
  { id: 'm-b', supports_reasoning: true, pricing: { prompt: 1, completion: 2 } },
]

function renderPanel(props: Partial<React.ComponentProps<typeof ChatSettingsPanel>> = {}) {
  return render(
    <DialogProvider>
      <ChatSettingsPanel open onClose={() => {}} creds={CREDS} {...props} />
    </DialogProvider>,
  )
}

function openChat() {
  useMessageGraphStore.getState().setCurrentChat({ id: 'chat-1', title: 'Chat', system_prompt: 'Old prompt' })
}

beforeEach(() => {
  vi.clearAllMocks()
  usePreferencesStore.getState().set({ availableModels: MODELS, selectedModel: 'm-a', settingsLastTab: 'ai' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ChatSettingsPanel tabs', () => {
  it('opens on the AI tab and remembers the tab the user switches to', () => {
    renderPanel()
    expect(screen.getByRole('tab', { name: 'AI' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: /^Model(:|$)/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Instructions' }))
    expect(screen.getByRole('tab', { name: 'Instructions' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('Custom instructions')).toBeInTheDocument()
    expect(usePreferencesStore.getState().settingsLastTab).toBe('instructions')

    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }))
    expect(screen.getByRole('radiogroup', { name: 'Theme' })).toBeInTheDocument()
  })

  it('closes on Escape and from the close button', () => {
    const onClose = vi.fn()
    renderPanel({ onClose })
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('ChatSettingsPanel instructions', () => {
  it('saves the custom instructions through the encrypting save', async () => {
    useUserSettingsStore.setState({ customInstructions: 'Be terse.' })
    renderPanel({ initialTab: 'instructions' })
    const field = screen.getByLabelText('Custom instructions') as HTMLTextAreaElement
    expect(field.value).toBe('Be terse.')

    fireEvent.change(field, { target: { value: 'Answer in British English.' } })
    const section = field.closest('div') as HTMLElement
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saveCustomInstructions).toHaveBeenCalledWith('Answer in British English.', CREDS))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it("saves this chat's system prompt for the open chat", async () => {
    openChat()
    renderPanel({ initialTab: 'instructions' })
    const field = screen.getByLabelText("This chat's system prompt") as HTMLTextAreaElement
    expect(field.value).toBe('Old prompt')

    fireEvent.change(field, { target: { value: 'You review Rust code.' } })
    fireEvent.click(within(field.closest('div') as HTMLElement).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saveChatSystemPrompt).toHaveBeenCalledWith('chat-1', 'You review Rust code.', CREDS))
  })

  it('disables the chat system prompt without an open chat and warns about unreadable instructions', () => {
    useUserSettingsStore.setState({ customInstructionsUnreadable: true })
    renderPanel({ initialTab: 'instructions' })
    expect(screen.getByLabelText("This chat's system prompt")).toBeDisabled()
    expect(screen.getByText('Open a chat to give it its own system prompt.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent("couldn't be decrypted")
  })

  it('shows a save error', async () => {
    vi.mocked(saveCustomInstructions).mockRejectedValueOnce(new Error('Network down'))
    renderPanel({ initialTab: 'instructions' })
    const field = screen.getByLabelText('Custom instructions')
    fireEvent.change(field, { target: { value: 'x' } })
    fireEvent.click(within(field.closest('div') as HTMLElement).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Network down')).toBeInTheDocument()
  })
})

describe('ChatSettingsPanel account', () => {
  it('has "Delete chat account" at the bottom of every tab, which asks before anything happens', () => {
    renderPanel()
    for (const tab of ['AI', 'Instructions', 'Appearance', 'Shared links']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }))
      const footer = screen.getByTestId('settings-account')
      expect(within(footer).getByRole('button', { name: 'Delete chat account' })).toBeInTheDocument()
      // After the tab's own content.
      expect(screen.getByRole('tabpanel').compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    fireEvent.click(within(screen.getByTestId('settings-account')).getByRole('button', { name: 'Delete chat account' }))
    const dialog = within(screen.getByTestId('delete-account-dialog'))
    expect(dialog.getByText('This deletes your chats, files, shared links, settings and PIN. It cannot be undone.')).toBeInTheDocument()
    expect(dialog.getByText('Your Chutes account and balance are not affected.')).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('delete-account-dialog')).not.toBeInTheDocument()
  })

  it('Escape in the delete dialog closes the dialog and leaves the panel open', () => {
    const onClose = vi.fn()
    renderPanel({ onClose })
    fireEvent.click(within(screen.getByTestId('settings-account')).getByRole('button', { name: 'Delete chat account' }))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('delete-account-dialog')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    // With the dialog gone, Escape is the panel's again.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Escape closes neither the delete dialog nor the panel once the deletion is confirmed', async () => {
    let stopped!: () => void
    vi.spyOn(api, 'cancelRunningCalls').mockReturnValueOnce(new Promise<void>((resolve) => { stopped = resolve }))
    const onClose = vi.fn()
    renderPanel({ onClose })
    fireEvent.click(within(screen.getByTestId('settings-account')).getByRole('button', { name: 'Delete chat account' }))
    fireEvent.click(screen.getByTestId('delete-account-confirm'))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.getByTestId('delete-account-dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    // Let the confirmation go on to a refusal, so nothing is left running.
    vi.spyOn(api, 'startStepUp').mockRejectedValueOnce(new Error('refused'))
    await act(async () => { stopped() })
    expect(await screen.findByRole('alert')).toHaveTextContent('refused')
  })
})

describe('ChatSettingsPanel appearance', () => {
  it('saves the theme with the rest of the appearance settings', () => {
    renderPanel({ initialTab: 'appearance' })
    fireEvent.click(screen.getByLabelText('Light'))
    expect(savePlainUserSettings).toHaveBeenCalledWith({
      chat_ui_settings: expect.objectContaining({ theme: 'light', font_size: 15, enter_to_send: true }),
    })

    fireEvent.click(screen.getByRole('switch', { name: 'Hide trim notices' }))
    expect(savePlainUserSettings).toHaveBeenLastCalledWith({
      chat_ui_settings: expect.objectContaining({ hide_trim_notices: true }),
    })
  })
})

describe('ChatSettingsPanel AI', () => {
  it('only shows the sampling parameters the model supports (and max tokens)', () => {
    renderPanel()
    expect(screen.getByTestId('sampling-temperature')).toBeInTheDocument()
    expect(screen.getByTestId('sampling-max_tokens')).toBeInTheDocument()
    expect(screen.queryByTestId('sampling-top_p')).toBeNull()
    // No reasoning toggle for a model without reasoning.
    expect(screen.queryByRole('switch', { name: 'Reasoning' })).toBeNull()
    expect(screen.getByTestId('settings-model-price')).toHaveTextContent('$0.50 in / $1 out per 1M tokens')
    expect(supportedSamplingKeys(undefined)).toHaveLength(8)
  })

  it('saves a model switch to the open chat after the debounce', async () => {
    vi.useFakeTimers()
    openChat()
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: /^Model(:|$)/ }))
    fireEvent.click(screen.getByText('m-b'))
    expect(usePreferencesStore.getState().selectedModel).toBe('m-b')
    expect(api.updateChatModelSettings).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(500) })

    expect(api.updateChatModelSettings).toHaveBeenCalledWith('chat-1', expect.objectContaining({ model: 'm-b' }))
    // The new model supports reasoning, so its toggle appears.
    expect(screen.getByRole('switch', { name: 'Reasoning' })).toBeInTheDocument()
  })

  it('saves a toggle with a fresh snapshot of the settings', async () => {
    vi.useFakeTimers()
    openChat()
    renderPanel()
    fireEvent.click(screen.getByRole('switch', { name: 'Strip reasoning from history' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(api.updateChatModelSettings).toHaveBeenCalledWith('chat-1', expect.objectContaining({
      model: 'm-a', strip_reasoning_from_history: false,
    }))
  })

  it('keeps changes local when no chat is open, and saves them as defaults on request', async () => {
    vi.useFakeTimers()
    renderPanel()
    expect(screen.getByText(/apply to the next chat you start/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Compare replies' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(api.updateChatModelSettings).not.toHaveBeenCalled()
    expect(usePreferencesStore.getState().multiModelEnabled).toBe(true)
    expect(screen.getByTestId('multi-model-settings')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Use these as my defaults for new chats' }))
    expect(savePlainUserSettings).toHaveBeenCalledWith({
      default_model_settings: expect.objectContaining({ model: 'm-a', multi_model_enabled: true }),
    })
  })

  it('saves the sampling values as a preset for the model', async () => {
    usePreferencesStore.getState().set({
      modelSamplingParams: { 'm-a': { temperature: 0.4 } },
      modelManuallyAdjustedParams: { 'm-a': new Set(['temperature']) },
    })
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Save as preset for this model' }))
    await waitFor(() => expect(savePlainUserSettings).toHaveBeenCalledWith({ model_presets: { 'm-a': { temperature: 0.4 } } }))
  })
})
