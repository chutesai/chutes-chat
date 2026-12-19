import { test, expect } from './fixtures'
import {
  createChat,
  getComposer,
  getGraphSnapshot,
  messageRow,
  openChatById,
  submitMessage,
  uniqueSuffix,
  useRealSendEndpoint,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { attachFiles, highlightedRow, lastMessage, requireMediaRoutes } from './media-helpers'

/**
 * The library: every stored file with its name and thumbnail
 * decrypted in the browser; filter by kind; open the source message; delete.
 * Skips against a backend without these routes (requireMediaRoutes).
 */

test('lists attachments with decrypted names, opens the source message, deletes', async ({ page }) => {
  const suffix = uniqueSuffix()
  const token = await requireMediaRoutes(page)
  await useRealSendEndpoint(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await attachFiles(page, [{ name: `ledger-${suffix}.csv`, mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') }])
  const input = getComposer(page)
  await input.fill(`Sum this ${suffix}`)
  const stored = waitForAssistantStore(page)
  await submitMessage(page, input)
  await stored
  await waitForGenerationToSettle(page)
  const userId = await lastMessage(page, 'user').getAttribute('data-message-id')

  await page.getByRole('link', { name: 'Library' }).click()
  await expect(page.getByTestId('library-page')).toBeVisible()
  const card = page.getByTestId('library-item').filter({ hasText: `ledger-${suffix}.csv` })
  await expect(card).toBeVisible({ timeout: 20_000 })
  await page.getByRole('tab', { name: 'Generated' }).click()
  await expect(card).toHaveCount(0)
  await page.getByRole('tab', { name: 'Documents' }).click()
  await expect(card).toBeVisible()

  await card.getByRole('link', { name: /Open chat/ }).click()
  await waitForChatReady(page)
  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(chat.id)
  await expect(highlightedRow(page, userId!)).toBeVisible({ timeout: 10_000 })

  await page.getByRole('link', { name: 'Library' }).click()
  const again = page.getByTestId('library-item').filter({ hasText: `ledger-${suffix}.csv` })
  await again.getByRole('button', { name: `Delete ledger-${suffix}.csv` }).click()
  await page.getByTestId('app-dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(again).toHaveCount(0)

  // The message still lists the attachment, now as deleted.
  await openChatById(page, chat.id)
  const chip = messageRow(page, userId!).getByTestId('attachment-chip')
  await chip.click()
  await expect(chip).toContainText('File deleted')
})
