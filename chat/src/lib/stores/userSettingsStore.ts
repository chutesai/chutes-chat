import { create } from 'zustand'
import * as api from '@/lib/api'
import type { ChatModelSettings, ChatUISettings, ContextDefaults, ModelSamplingPreset, ThemeMode } from '@/lib/types'
import { DEFAULT_CHAT_UI_SETTINGS } from '@/lib/types'
import { Aad } from '@/lib/encryption'
import { decryptOptional, encryptText, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { readThemeCookie } from '@/lib/theme'
import { usePreferencesStore } from './preferencesStore'

/**
 * The user's account-level settings (`GET/PUT /users/me/settings`). Custom
 * instructions are ciphertext on the server and decrypted here (memory
 * only); everything else is plain JSON.
 */
interface UserSettingsState {
  loaded: boolean
  /** Decrypted custom instructions ('' when none). */
  customInstructions: string
  /** True when stored instructions exist but couldn't be decrypted. */
  customInstructionsUnreadable: boolean
  favoriteModels: string[]
  modelPresets: Record<string, ModelSamplingPreset>
  defaultModelSettings: ChatModelSettings | null
  contextDefaults: ContextDefaults | null
  chatUISettings: ChatUISettings | null
  reset: () => void
}

const initialState = {
  loaded: false,
  customInstructions: '',
  customInstructionsUnreadable: false,
  favoriteModels: [] as string[],
  modelPresets: {} as Record<string, ModelSamplingPreset>,
  defaultModelSettings: null as ChatModelSettings | null,
  contextDefaults: null as ContextDefaults | null,
  chatUISettings: null as ChatUISettings | null,
}

export const useUserSettingsStore = create<UserSettingsState>()((set) => ({
  ...initialState,
  reset: () => set({ ...initialState }),
}))

function applyUISettings(settings: ChatUISettings | null | undefined) {
  // An account that never saved a theme keeps the one this browser uses
  // (the cookie lib/theme.ts keeps, e.g. picked on the sign-in page).
  const theme = settings?.theme ?? readThemeCookie() ?? DEFAULT_CHAT_UI_SETTINGS.theme
  usePreferencesStore.getState().set({ chatUISettings: { ...DEFAULT_CHAT_UI_SETTINGS, ...(settings ?? {}), theme } })
}

// Fields absent from a (partial) server answer keep their current value.
function applySettings(settings: api.UserSettings, customInstructions?: { text: string; unreadable: boolean }) {
  const current = useUserSettingsStore.getState()
  const has = (key: keyof api.UserSettings) => settings[key] !== undefined
  const chatUISettings = has('chat_ui_settings') ? settings.chat_ui_settings ?? null : current.chatUISettings
  useUserSettingsStore.setState({
    loaded: true,
    favoriteModels: has('favorite_models')
      ? (Array.isArray(settings.favorite_models) ? settings.favorite_models : [])
      : current.favoriteModels,
    modelPresets: has('model_presets') ? settings.model_presets ?? {} : current.modelPresets,
    defaultModelSettings: has('default_model_settings') ? settings.default_model_settings ?? null : current.defaultModelSettings,
    contextDefaults: has('context_defaults') ? settings.context_defaults ?? null : current.contextDefaults,
    chatUISettings,
    ...(customInstructions
      ? { customInstructions: customInstructions.text, customInstructionsUnreadable: customInstructions.unreadable }
      : {}),
  })
  applyUISettings(chatUISettings)
}

/** Load and decrypt the user's settings. */
export async function loadUserSettings(creds: EncryptionCredentials): Promise<void> {
  const settings = await api.getUserSettings()
  const hasInstructions = Boolean(settings.custom_instructions_encrypted && settings.custom_instructions_iv)
  const text = await decryptOptional(
    settings.custom_instructions_encrypted,
    settings.custom_instructions_iv,
    settings.custom_instructions_enc_version,
    creds,
    Aad.customInstructions(),
  )
  applySettings(settings, { text: text ?? '', unreadable: hasInstructions && text === null })
}

/** Encrypt and save the custom instructions (blank clears them). */
export async function saveCustomInstructions(text: string, creds: EncryptionCredentials): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) {
    const saved = await api.updateUserSettings({
      custom_instructions_encrypted: null,
      custom_instructions_iv: null,
      custom_instructions_enc_version: null,
    })
    applySettings(saved, { text: '', unreadable: false })
    return
  }
  const encrypted = await encryptText(trimmed, creds, Aad.customInstructions())
  const saved = await api.updateUserSettings({
    custom_instructions_encrypted: encrypted.encryptedContent,
    custom_instructions_iv: encrypted.iv,
    custom_instructions_enc_version: encrypted.enc_version,
  })
  applySettings(saved, { text: trimmed, unreadable: false })
}

/** Save any subset of the plain (non-encrypted) settings. */
export async function savePlainUserSettings(
  settings: Pick<api.UserSettings, 'favorite_models' | 'model_presets' | 'default_model_settings' | 'chat_ui_settings' | 'context_defaults'>,
): Promise<void> {
  // Optimistic for snappy toggles; the server answer then wins.
  const optimistic: Partial<UserSettingsState> = {}
  if (settings.favorite_models) optimistic.favoriteModels = settings.favorite_models
  if (settings.model_presets) optimistic.modelPresets = settings.model_presets
  if (settings.chat_ui_settings) {
    optimistic.chatUISettings = settings.chat_ui_settings
    applyUISettings(settings.chat_ui_settings)
  }
  useUserSettingsStore.setState(optimistic)
  const saved = await api.updateUserSettings(settings)
  applySettings(saved)
}

/**
 * Save the theme (the sun/moon toggle) into the Appearance settings
 * without touching the rest of them: the loaded settings when this page
 * has them, else the server's current copy (a page like the library
 * doesn't load them).
 */
export async function saveThemePreference(theme: ThemeMode): Promise<void> {
  const state = useUserSettingsStore.getState()
  const current = state.loaded
    ? { ...DEFAULT_CHAT_UI_SETTINGS, ...(state.chatUISettings ?? {}) }
    : { ...DEFAULT_CHAT_UI_SETTINGS, ...((await api.getUserSettings()).chat_ui_settings ?? {}) }
  await savePlainUserSettings({ chat_ui_settings: { ...current, theme } })
}
