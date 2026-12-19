import { test, expect } from './fixtures'
import {
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getGraphSnapshot,
  getMessageList,
  messageRow,
  openChatById,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'

/**
 * Phone layout (the `mobile` project only: Pixel 7, touch). These pin what
 * differs on a phone viewport: the sidebar is an overlay that starts closed
 * and closes after picking a chat, there is no view switcher, sends go
 * through the Send button, and message actions are tappable without hover.
 */

const sidebar = (page: import('@playwright/test').Page) => page.getByRole('complementary', { name: 'Chats' })

test('phone: send, regenerate and switch versions by tapping', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  await page.goto('/')
  await waitForChatReady(page)
  await expect(sidebar(page)).toBeHidden()
  await expect(page.getByRole('group', { name: 'View' })).toBeHidden()

  const turn = await sendMessageAndWaitForPersistence(page, `Phone hello ${suffix}`)
  const row = messageRow(page, turn.assistantMessageId!)
  // Actions are visible without hovering.
  const regenerate = row.getByRole('button', { name: 'Regenerate response' })
  await expect(regenerate).toBeVisible()
  const stored = page.waitForResponse((r) => r.url().includes('/messages/store') && r.request().postDataJSON()?.sender === 'assistant')
  await regenerate.tap()
  const rerolled = (await (await stored).json()).id as string
  await waitForGenerationToSettle(page)
  await expect(messageRow(page, rerolled).getByTestId('branch-navigator')).toContainText('2 / 2')
  await messageRow(page, rerolled).getByRole('button', { name: 'Previous version' }).tap()
  await expect(messageRow(page, turn.assistantMessageId!).getByTestId('branch-navigator')).toContainText('1 / 2')
})

test('phone: the sidebar is an overlay that closes after opening a chat', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await sendMessageAndWaitForPersistence(page, `Phone sidebar ${suffix}`)
  const other = await createChat(page, token)
  await openChatById(page, other.id)
  await expect(sidebar(page)).toBeHidden()

  await page.getByRole('button', { name: 'Toggle sidebar' }).tap()
  await expect(sidebar(page)).toBeVisible()
  await sidebar(page).getByRole('button', { name: new RegExp(`Phone sidebar ${suffix}`) }).first().tap()
  await expect(sidebar(page)).toBeHidden()
  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(chat.id)
  await expect(getMessageList(page).getByText(`Phone sidebar ${suffix}`, { exact: true })).toBeVisible()

  // Its close button closes it too.
  await page.getByRole('button', { name: 'Toggle sidebar' }).tap()
  await expect(sidebar(page)).toBeVisible()
  await page.getByRole('button', { name: 'Close sidebar' }).tap()
  await expect(sidebar(page)).toBeHidden()
})
