import { test, expect, Page } from './fixtures'
import {
  ALT_MODEL_1,
  API_URL,
  authHeaders,
  createChat,
  DEFAULT_MODEL,
  enableTestModeHeaders,
  flattenTree,
  getAccessToken,
  getActiveMessageId,
  getComposer,
  getMessageList,
  getMessageTree,
  messageRow,
  openChatById,
  submitMessage,
  uniqueSuffix,
} from './helpers'
import { closeChatSettings, openChatSettings, pickModel, settingsPanel } from './chat-test-utils'

/**
 * Multi-model compare: one message goes to N models in parallel
 * (N `/send` calls), the replies are stored as siblings under the user
 * message, "Use this reply" activates one, and a reload keeps that choice.
 */

async function enableCompare(page: Page, primaryRequests: number, otherModel: string) {
  await openChatSettings(page, 'AI')
  const panel = settingsPanel(page)
  await panel.getByRole('switch', { name: 'Compare replies' }).click()
  const primary = panel.getByLabel('Replies from the selected model')
  await primary.fill(String(primaryRequests))
  await primary.press('Enter')
  await pickModel(page, 'Add a model to compare', otherModel, panel)
  await expect(panel.getByRole('spinbutton', { name: otherModel, exact: true })).toBeVisible()
  await expect(panel.getByText(`${primaryRequests + 1} of`)).toBeVisible()
  await closeChatSettings(page)
}

test('multi-model compare stores N siblings, keeps the pick, and survives a reload', async ({ page }) => {
  const suffix = uniqueSuffix()
  const sends = await enableTestModeHeaders(page, {
    responseText: (n, body) => `COMPARE_${n} from ${body.model}`,
  })
  const storeBodies: any[] = []
  await page.route('**/api/chat/messages/store', async (route) => {
    if (route.request().method() === 'POST') storeBodies.push(route.request().postDataJSON())
    await route.fallback()
  })
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)

  await enableCompare(page, 2, ALT_MODEL_1)

  const input = getComposer(page)
  await input.fill(`Compare me ${suffix}`)
  await submitMessage(page, input)

  const panel = page.getByTestId('multi-model-panel')
  await expect(panel.getByRole('heading', { name: 'Compare 3 replies' })).toBeVisible({ timeout: 20_000 })
  const cards = panel.getByTestId('multi-model-card')
  await expect(cards).toHaveCount(3)

  // Three parallel sends: the selected model twice, Mock/Alt-1 once.
  expect(sends.requests.map((r) => r.model).sort()).toEqual([ALT_MODEL_1, DEFAULT_MODEL, DEFAULT_MODEL].sort())
  // Stored as siblings: one user message, three replies under it, flagged as
  // rerolls after the first, ordered.
  await expect.poll(() => storeBodies.filter((b) => b.sender === 'assistant').length).toBe(3)
  const userStore = storeBodies.find((b) => b.sender === 'user')
  const replyStores = storeBodies.filter((b) => b.sender === 'assistant')
  expect(new Set(replyStores.map((b) => b.parent_message_id)).size).toBe(1)
  expect(replyStores.filter((b) => !b.is_reroll)).toHaveLength(1)
  expect(replyStores.map((b) => b.order_index).sort()).toEqual([0, 1, 2])
  expect(replyStores.map((b) => b.model).sort()).toEqual([ALT_MODEL_1, DEFAULT_MODEL, DEFAULT_MODEL].sort())

  const tree = await getMessageTree(page, token, chat.id)
  const nodes = flattenTree(tree.tree)
  const user = nodes.find((n) => n.sender === 'user')!
  expect(user.children).toHaveLength(3)
  expect(user.id).toBe(userStore.client_id ?? user.id)

  // Pick the Alt-1 reply (whichever card it landed in).
  const altCard = cards.filter({ hasText: `from ${ALT_MODEL_1}` })
  await expect(altCard).toHaveCount(1)
  const chosenText = `COMPARE_${((await altCard.textContent()) ?? "").match(/COMPARE_(\d+) from/)![1]} from ${ALT_MODEL_1}`
  const activated = page.waitForResponse((r) => r.url().includes('/activate-reroll') && r.request().method() === 'POST')
  await altCard.getByRole('button', { name: 'Use this reply' }).click()
  expect((await activated).ok()).toBe(true)
  await expect(panel).toBeHidden()

  const list = getMessageList(page)
  await expect(list.getByText(chosenText, { exact: true })).toBeVisible()
  const chosen = user.children.find((c) => (c.model as string) === ALT_MODEL_1)!
  await expect.poll(() => getActiveMessageId(page, token, chat.id)).toBe(chosen.id)
  await expect(messageRow(page, chosen.id).getByTestId('branch-navigator')).toContainText('/ 3')

  // A reload keeps the choice.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openChatById(page, chat.id)
  await expect(getMessageList(page).getByText(chosenText, { exact: true })).toBeVisible()
  await expect(messageRow(page, chosen.id).getByTestId('branch-navigator')).toContainText('/ 3')
  expect(await getActiveMessageId(page, token, chat.id)).toBe(chosen.id)

  // The other replies are still there as versions, each with its model.
  const rerolls = await (await page.request.get(`${API_URL}/messages/${chosen.id}/rerolls`, { headers: authHeaders(token) })).json()
  expect(rerolls.rerolls.map((r: any) => r.model).sort()).toEqual([ALT_MODEL_1, DEFAULT_MODEL, DEFAULT_MODEL].sort())
})

test('discarding a comparison deletes every reply', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await enableCompare(page, 1, ALT_MODEL_1)

  const input = getComposer(page)
  await input.fill(`Compare and discard ${suffix}`)
  await submitMessage(page, input)
  const panel = page.getByTestId('multi-model-panel')
  await expect(panel.getByRole('heading', { name: 'Compare 2 replies' })).toBeVisible({ timeout: 20_000 })
  await panel.getByRole('button', { name: /Discard all/ }).click()
  const dialog = page.getByTestId('app-dialog')
  if (await dialog.isVisible({ timeout: 1500 }).catch(() => false)) await dialog.getByRole('button', { name: /^(Delete|Discard|OK)/ }).click()
  await expect(panel).toBeHidden()
  await expect.poll(async () => flattenTree((await getMessageTree(page, token, chat.id)).tree).map((n) => n.sender)).toEqual(['user'])
})
