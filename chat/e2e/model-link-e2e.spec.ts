import { test, expect } from './fixtures'
import { API_URL, BASE_URL, DEFAULT_MODEL, E2E_PIN, TEST_MODE_HEADER, expectOk, uniqueSuffix, waitForChatReady } from './helpers'

/**
 * `/?model=<id>` (chutes.ai's "Chat with this model" links, chat/src/lib/requested-model.ts): a new chat with that
 * model, after a sign-in that returns through a full page load (as from the Chutes IdP) and the PIN setup; an image
 * model opens image mode; anything the lists don't have keeps the default model without an error.
 */

const modelButton = (page: import('@playwright/test').Page) => page.getByRole('button', { name: 'Model', exact: true })
const composerMode = (page: import('@playwright/test').Page, mode: 'Chat' | 'Image') =>
  page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: mode })

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } })

  test('a model link survives the sign-in round trip and the PIN setup', async ({ page }) => {
    await page.goto('/?model=Mock%2FAlt-1&utm_source=chutes.ai')
    await page.waitForURL(/\/signin\/$/)

    // Signed in by the test-mode sign-in, then back through /auth/callback/ as a new page load (where the Chutes
    // IdP returns): nothing of the first page's memory is left.
    const login = await page.request.post(`${API_URL}/test/login`, {
      data: { username: `e2e-link-${uniqueSuffix()}`.slice(0, 60) },
      headers: { Origin: BASE_URL, [TEST_MODE_HEADER]: 'true' },
    })
    await expectOk(login, 'test login')
    await page.goto('/auth/callback/')
    await page.waitForURL(/\/setup-pin\//)
    await page.getByLabel(/^PIN/).fill(E2E_PIN)
    await page.getByLabel('Confirm PIN').fill(E2E_PIN)
    await page.getByRole('button', { name: 'Set PIN' }).click()
    await page.waitForURL((url) => url.pathname === '/')
    await waitForChatReady(page)

    await expect(modelButton(page)).toContainText('Mock/Alt-1')
    await expect(composerMode(page, 'Chat')).toHaveAttribute('aria-pressed', 'true')
    expect(new URL(page.url()).searchParams.has('model')).toBe(false)
    // Used once: a reload shows the default model again.
    await page.reload()
    await waitForChatReady(page)
    await expect(modelButton(page)).toContainText(DEFAULT_MODEL)
  })
})

test('an image model link opens image mode with that model', async ({ page }) => {
  await page.goto('/?model=Qwen-Image-TEE&utm_source=chutes.ai')
  await waitForChatReady(page)
  await expect(composerMode(page, 'Image')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('combobox', { name: 'Image model' })).toHaveValue('generate:Qwen-Image-TEE')
  expect(new URL(page.url()).search).toBe('?utm_source=chutes.ai')
})

test('a model the lists do not have keeps the default model, without an error', async ({ page }) => {
  for (const value of ['retired%2FModel', '%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E']) {
    await page.goto(`/?model=${value}`)
    await waitForChatReady(page)
    await expect(modelButton(page)).toContainText(DEFAULT_MODEL)
    await expect(composerMode(page, 'Chat')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText('retired/Model')
    await expect(page.locator('img[src="x"]')).toHaveCount(0)
    expect(new URL(page.url()).searchParams.has('model')).toBe(false)
  }
})
