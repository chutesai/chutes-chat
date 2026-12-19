import { test, expect } from './fixtures'
import {
  createChat,
  getComposer,
  messageRow,
  openChatById,
  submitMessage,
  uniqueSuffix,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { expectImagesDecrypted, lastMessage, requireMediaRoutes } from './media-helpers'

/**
 * Image mode against the backend's stub image chute (an 8x8
 * PNG coloured by the prompt): pick an image model, send a prompt, get an
 * encrypted image reply; regenerate makes a second version; the lightbox
 * downloads the decrypted image; the reply decrypts after a reload.
 * Skips against a backend without these routes (requireMediaRoutes).
 */

test('generates, regenerates and downloads an image in image mode', async ({ page }) => {
  const suffix = uniqueSuffix()
  const token = await requireMediaRoutes(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)

  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Image' }).click()
  const picker = page.getByRole('combobox', { name: 'Image model' })
  await expect(picker).toBeEnabled({ timeout: 20_000 })
  await expect(picker.locator('option')).not.toHaveCount(0)

  const input = getComposer(page)
  await input.fill(`a red lighthouse at dusk ${suffix}`)
  const stored = waitForAssistantStore(page)
  await submitMessage(page, input)
  const first = await stored
  await waitForGenerationToSettle(page)

  const reply = messageRow(page, first.id)
  await expectImagesDecrypted(reply, 'generated-image', 1)
  // An image reply has no Continue; Regenerate re-runs the image model.
  await expect(reply.getByRole('button', { name: 'Continue response' })).toHaveCount(0)

  const second = waitForAssistantStore(page)
  await reply.hover()
  await reply.getByRole('button', { name: 'Regenerate image' }).click()
  const regenerated = await second
  await waitForGenerationToSettle(page)
  expect(regenerated.id).not.toBe(first.id)
  await expectImagesDecrypted(messageRow(page, regenerated.id), 'generated-image', 1)
  await expect(messageRow(page, regenerated.id).getByTestId('branch-navigator')).toContainText('2')

  // Lightbox + download of the decrypted image.
  await messageRow(page, regenerated.id).getByTestId('generated-image').click()
  const lightbox = page.getByTestId('image-lightbox')
  await expect(lightbox.getByRole('img')).toHaveAttribute('src', /^blob:/)
  const download = page.waitForEvent('download')
  await lightbox.getByRole('button', { name: /Download/ }).click()
  expect((await download).suggestedFilename()).toMatch(/\.(png|jpg|webp)$/)
  await page.keyboard.press('Escape')

  await page.reload()
  await waitForChatReady(page)
  await expectImagesDecrypted(lastMessage(page, 'assistant'), 'generated-image', 1)
})
