import { test, expect } from './fixtures'
import {
  BACKEND_STUB_RESPONSE,
  createChat,
  getComposer,
  openChatById,
  submitMessage,
  uniqueSuffix,
  useRealSendEndpoint,
  VISION_TOOLS_MODEL,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { expectImagesDecrypted, lastMessage, requireMediaRoutes } from './media-helpers'
import { pickModel } from './chat-test-utils'

/**
 * Tools during /send against the backend's stubs: with a tool
 * on, the stub model calls it once, then answers TEST_RESPONSE. The image
 * tool returns a small PNG that the browser encrypts, uploads and adds to
 * the reply. Web search is off, and the session says so (web_search_enabled
 * false). Skips against a backend without these routes (requireMediaRoutes).
 */

test('web search is off: no Search toggle, and a send carries no search flag', async ({ page }) => {
  const suffix = uniqueSuffix()
  const token = await requireMediaRoutes(page)
  const send = await useRealSendEndpoint(page)
  const chat = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  await openChatById(page, chat.id)
  await expect(page.getByRole('button', { name: 'Image tool', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toHaveCount(0)

  const input = getComposer(page)
  await input.fill(`otters ${suffix}`)
  const stored = waitForAssistantStore(page)
  await submitMessage(page, input)
  await stored
  await waitForGenerationToSettle(page)
  expect(send.requests.at(-1)!.tools?.web_search ?? false).toBe(false)
  await expect(lastMessage(page, 'assistant')).toContainText(BACKEND_STUB_RESPONSE)
})

test('the image tool adds an encrypted generated image to the reply', async ({ page }) => {
  const suffix = uniqueSuffix()
  const token = await requireMediaRoutes(page)
  const send = await useRealSendEndpoint(page)
  const chat = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  await openChatById(page, chat.id)
  await page.getByRole('button', { name: 'Image tool', exact: true }).click()

  const input = getComposer(page)
  await input.fill(`draw a lighthouse ${suffix}`)
  const stored = waitForAssistantStore(page)
  await submitMessage(page, input)
  const storedBody = await stored
  await waitForGenerationToSettle(page)
  expect(send.requests.at(-1)!.tools).toMatchObject({ generate_image: true })

  const reply = lastMessage(page, 'assistant')
  await expect(reply).toContainText(BACKEND_STUB_RESPONSE)
  await expectImagesDecrypted(reply, 'generated-image', 1)
  expect(storedBody.id).toBeTruthy()

  await page.reload()
  await waitForChatReady(page)
  await expectImagesDecrypted(lastMessage(page, 'assistant'), 'generated-image', 1)
})

test('tool toggles are disabled for a model the catalog says cannot call tools', async ({ page }) => {
  const token = await requireMediaRoutes(page)
  const chat = await createChat(page, token) // default model: no tools
  await openChatById(page, chat.id)
  await expect(page.getByRole('button', { name: 'Image tool', exact: true })).toBeDisabled()
})

test('tool toggles belong to their chat: a new chat starts with them off', async ({ page }) => {
  const token = await requireMediaRoutes(page)
  const first = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  const second = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  const imageTool = page.getByRole('button', { name: 'Image tool', exact: true })

  await openChatById(page, first.id)
  await imageTool.click()
  await expect(imageTool).toHaveAttribute('aria-pressed', 'true')

  // New chat: off, even with a tool-capable model picked.
  await page.getByRole('button', { name: 'New chat' }).click()
  await pickModel(page, 'Model', VISION_TOOLS_MODEL)
  await expect(imageTool).toBeEnabled()
  await expect(imageTool).toHaveAttribute('aria-pressed', 'false')

  // Another chat has its own toggle.
  await openChatById(page, second.id)
  await expect(imageTool).toHaveAttribute('aria-pressed', 'false')

  // Switching back restores each chat's state.
  await openChatById(page, first.id)
  await expect(imageTool).toHaveAttribute('aria-pressed', 'true')
  await openChatById(page, second.id)
  await expect(imageTool).toHaveAttribute('aria-pressed', 'false')

  // Nothing about them is stored in the browser.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }))
  expect(stored).not.toMatch(/webSearchEnabled|imageToolEnabled/)
})
