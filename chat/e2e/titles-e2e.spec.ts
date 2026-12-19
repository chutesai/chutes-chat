import { test, expect } from './fixtures'
import { getComposer, submitMessage, uniqueSuffix, useRealSendEndpoint, waitForAssistantStore, waitForChatReady } from './helpers'
import { requireMediaRoutes } from './media-helpers'

/**
 * Generated titles: after the first reply in a new chat the
 * browser asks /titles/generate (test stub: "Test title: <first 3 words>"),
 * encrypts the title and saves it. Skips against a backend without these
 * routes (requireMediaRoutes).
 */

test('a new chat gets a generated title after its first reply', async ({ page }) => {
  const suffix = uniqueSuffix()
  await requireMediaRoutes(page)
  await useRealSendEndpoint(page)
  await page.goto('/')
  await waitForChatReady(page)
  const sidebar = page.getByRole('complementary', { name: 'Chats' })

  const titleRequest = page.waitForRequest((r) => r.url().endsWith('/titles/generate') && r.method() === 'POST')
  // Titles travel as ciphertext only.
  const titlePatches: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && /\/chats\/[^/]+\/title$/.test(r.url())) titlePatches.push(r.postData() ?? '')
  })
  const input = getComposer(page)
  await input.fill(`plan weekend hike ${suffix}`)
  const stored = waitForAssistantStore(page)
  await submitMessage(page, input)
  await stored
  const request = await titleRequest
  expect(request.postDataJSON().text).toContain(`plan weekend hike ${suffix}`)

  await expect(sidebar.getByText('Test title: plan weekend hike', { exact: false })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('chat-main').locator('header')).toContainText('Test title: plan weekend hike')
  expect(titlePatches.length).toBeGreaterThanOrEqual(2) // the first-message title, then the generated one
  for (const body of titlePatches) {
    expect(body).not.toContain('Test title')
    expect(body).not.toContain('weekend')
  }
})
