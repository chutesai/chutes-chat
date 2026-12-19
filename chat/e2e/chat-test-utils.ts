import { expect, Locator, Page } from '@playwright/test'
import { API_URL, authHeaders, getChatData, waitForChatReady } from './helpers'

/**
 * Settings-panel and chat-row helpers.
 */

export type SettingsTabLabel = 'AI' | 'Instructions' | 'Appearance'

export function settingsPanel(page: Page): Locator {
  return page.getByTestId('chat-settings-panel')
}

export async function openChatSettings(page: Page, tab?: SettingsTabLabel) {
  await waitForChatReady(page)
  await page.getByRole('button', { name: 'Chat settings' }).click()
  await expect(settingsPanel(page).getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  if (tab) await selectChatSettingsTab(page, tab)
}

export async function selectChatSettingsTab(page: Page, label: SettingsTabLabel) {
  const tab = settingsPanel(page).getByRole('tab', { name: label, exact: true })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

export async function closeChatSettings(page: Page) {
  await settingsPanel(page).getByRole('button', { name: 'Close settings' }).click()
  await expect(settingsPanel(page)).toBeHidden()
}

/** Pick a model in a ModelSelect (the trigger is labelled `triggerLabel`). */
export async function pickModel(page: Page, triggerLabel: string, modelId: string, scope: Locator | Page = page) {
  await scope.getByRole('button', { name: triggerLabel }).click()
  const option = page.getByRole('option').filter({ has: page.getByTestId('model-id').getByText(modelId, { exact: true }) }).first()
  await expect(option).toBeVisible()
  await option.click()
}

export async function getChatById(page: Page, token: string, chatId: string) {
  return getChatData(page, token, chatId)
}

/** Poll the server copy of a chat's `model_settings[key]` (missing counts as null/false). */
export async function expectChatSetting(page: Page, token: string, chatId: string, key: string, expected: unknown, timeout = 10_000) {
  await expect.poll(async () => {
    const chat = await getChatById(page, token, chatId)
    const value = chat.model_settings?.[key]
    if (value === undefined && (expected === null || expected === false)) return expected
    return value
  }, { timeout }).toEqual(expected)
}

export async function getUserSettings(page: Page, token: string) {
  const response = await page.request.get(`${API_URL}/users/me/settings`, { headers: authHeaders(token) })
  expect(response.ok()).toBe(true)
  return response.json()
}
