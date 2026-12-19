import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getUserSettings: vi.fn(),
  updateUserSettings: vi.fn(async (settings) => settings),
}))

import * as api from '@/lib/api'
import { THEME_COOKIE } from '@/lib/theme'
import { usePreferencesStore } from './preferencesStore'
import { loadUserSettings, saveThemePreference, useUserSettingsStore } from './userSettingsStore'

afterEach(() => {
  vi.clearAllMocks()
  document.cookie = `${THEME_COOKIE}=; Max-Age=0; Path=/`
})

describe('saveThemePreference (the sun/moon toggle)', () => {
  it('changes only the theme of the loaded Appearance settings', async () => {
    useUserSettingsStore.setState({ loaded: true, chatUISettings: { theme: 'light', font_size: 18, message_width: 'wide' } })
    await saveThemePreference('dark')
    expect(api.getUserSettings).not.toHaveBeenCalled()
    expect(api.updateUserSettings).toHaveBeenCalledWith({
      chat_ui_settings: expect.objectContaining({ theme: 'dark', font_size: 18, message_width: 'wide' }),
    })
    expect(usePreferencesStore.getState().chatUISettings.theme).toBe('dark')
  })

  it('reads the server copy first on a page that has not loaded the settings (the library)', async () => {
    vi.mocked(api.getUserSettings).mockResolvedValue({ chat_ui_settings: { theme: 'light', font_size: 13, enter_to_send: false } })
    await saveThemePreference('dark')
    expect(api.updateUserSettings).toHaveBeenCalledWith({
      chat_ui_settings: expect.objectContaining({ theme: 'dark', font_size: 13, enter_to_send: false }),
    })
  })

  it('a new account without a saved theme keeps the one this browser uses', async () => {
    document.cookie = `${THEME_COOKIE}=dark; Path=/`
    vi.mocked(api.getUserSettings).mockResolvedValue({ chat_ui_settings: { font_size: 16 } })
    await loadUserSettings({ userId: 'u1' })
    expect(usePreferencesStore.getState().chatUISettings).toMatchObject({ theme: 'dark', font_size: 16 })
  })
})
