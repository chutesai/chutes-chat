import { test, expect, Page } from './fixtures'
import {
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getGraphSnapshot,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
} from './helpers'
import { highlightedRow } from './media-helpers'

/**
 * Local chat search: an index of decrypted titles and messages
 * built in this browser. Ctrl/Cmd+K opens it; a result opens its chat,
 * switches to the message's branch if needed, scrolls to it and highlights
 * it. Search is all client-side, so this spec needs no file or image routes.
 */

async function openSearch(page: Page) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  const dialog = page.getByTestId('search-dialog')
  await expect(dialog).toBeVisible()
  return dialog
}

test('finds a message in another chat, opens it and scrolls to it', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/[^a-z0-9]/gi, '')
  const word = `quokka${suffix}`
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const target = await createChat(page, token)
  await openChatById(page, target.id)
  const hit = await sendMessageAndWaitForPersistence(page, `Where do ${word} live?`)
  await sendMessageAndWaitForPersistence(page, `Another question ${suffix}`)

  const other = await createChat(page, token)
  await openChatById(page, other.id)
  await sendMessageAndWaitForPersistence(page, `Unrelated ${suffix}`)

  const dialog = await openSearch(page)
  await dialog.getByRole('combobox', { name: 'Search chats' }).fill(word)
  // The chat's generated title matches too: open the message result.
  const result = dialog.getByTestId('search-result').filter({ has: page.getByTestId('search-snippet') }).first()
  await expect(result).toBeVisible()
  await expect(result.getByTestId('search-snippet').locator('mark').first()).toHaveText(new RegExp(word, 'i'))
  await result.click()

  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(target.id)
  await expect(highlightedRow(page, hit.userMessageId!)).toBeVisible({ timeout: 10_000 })
  await expect(messageRow(page, hit.userMessageId!)).toBeInViewport()
})

test('opening a result on another branch switches to that branch first', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/[^a-z0-9]/gi, '')
  const word = `narwhal${suffix}`
  await enableTestModeHeaders(page, { responseText: (n) => (n === 2 ? `The ${word} answer` : `Plain answer ${n}`) })
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const turn = await sendMessageAndWaitForPersistence(page, `Tell me something ${suffix}`)
  const sibling = (await rerollAndWait(page, turn.assistantMessageId!))!
  await expect(messageRow(page, sibling)).toContainText(word)
  // Back to the first version: the hit is now off the active path.
  await messageRow(page, sibling).getByRole('button', { name: 'Previous version' }).click()
  await expect.poll(async () => (await getGraphSnapshot(page)).activePath).not.toContain(sibling)

  const dialog = await openSearch(page)
  await dialog.getByRole('combobox', { name: 'Search chats' }).fill(word)
  await dialog.getByTestId('search-result').filter({ has: page.getByTestId('search-snippet') }).first().click()
  await expect.poll(async () => (await getGraphSnapshot(page)).activePath, { timeout: 10_000 }).toContain(sibling)
  await expect(highlightedRow(page, sibling)).toBeVisible({ timeout: 10_000 })
})
