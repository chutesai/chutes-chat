import { test, expect, Page } from './fixtures'
import {
  clickMessageMenuItem,
  createChat,
  enableTestModeHeaders,
  flattenTree,
  getAccessToken,
  getChatData,
  getGraphSnapshot,
  getMessageList,
  getMessageTree,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessageAndWaitForPersistence,
  switchToFlowView,
  uniqueSuffix,
} from './helpers'

/**
 * Fork from a message (`POST /chats/{id}/fork`): the new chat holds exactly
 * the path from the root to that message (no siblings, nothing after it),
 * with that copy active; the original chat is untouched; and the fork shows
 * up in the sidebar with its title and preview at once. Every ciphertext
 * names its chat and message, so the browser rebinds the copies
 * (`POST /messages/batch/reencrypt`, the title too): same plaintext, new
 * ciphertext.
 */

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Chats' })

async function replyText(page: Page, id: string) {
  return ((await messageRow(page, id).textContent()) ?? '').match(/TEST_RESPONSE_\d+/)![0]
}

/** A chat U1 R1(+ a reroll sibling, not active) U2 R2 U3 R3. */
async function branchedChat(page: Page, suffix: string) {
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const t1 = await sendMessageAndWaitForPersistence(page, `Fork U1 ${suffix}`)
  const t2 = await sendMessageAndWaitForPersistence(page, `Fork U2 ${suffix}`)
  const t3 = await sendMessageAndWaitForPersistence(page, `Fork U3 ${suffix}`)
  const sibling = (await rerollAndWait(page, t1.assistantMessageId!))!
  await messageRow(page, sibling).getByRole('button', { name: 'Previous version' }).click()
  await expect(messageRow(page, t3.assistantMessageId!)).toBeVisible()
  return { token, chatId: chat.id as string, t1, t2, t3, sibling } as {
    token: string
    chatId: string
    t1: { userMessageId: string; assistantMessageId: string }
    t2: { userMessageId: string; assistantMessageId: string }
    t3: { userMessageId: string; assistantMessageId: string }
    sibling: string
  }
}

test('fork from a message copies exactly the root-to-message path and leaves the original alone', async ({ page }) => {
  const suffix = uniqueSuffix()
  // The chat is titled twice: its first message at once, then the generated title after the first reply. Read the
  // original only after both, so the fork copies the title this test compares against.
  let titleWrites = 0
  page.on('response', (r) => {
    if (r.request().method() === 'PATCH' && /\/chats\/[^/]+\/title$/.test(new URL(r.url()).pathname)) titleWrites += 1
  })
  const { token, chatId, t1, t2, t3, sibling } = await branchedChat(page, suffix)
  await expect.poll(() => titleWrites, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
  const r2Text = await replyText(page, t2.assistantMessageId)
  const r3Text = await replyText(page, t3.assistantMessageId)
  const originalBefore = await getMessageTree(page, token, chatId)
  const originalChatBefore = await getChatData(page, token, chatId)

  const forked = page.waitForResponse((r) => r.url().includes(`/chats/${chatId}/fork`) && r.request().method() === 'POST')
  const rebound = page.waitForResponse((r) => r.url().includes('/messages/batch/reencrypt') && r.request().method() === 'POST')
  await clickMessageMenuItem(page, t2.assistantMessageId, 'Fork from here')
  const forkResponse = await forked
  expect(forkResponse.ok()).toBe(true)
  const fork = await forkResponse.json()
  expect(fork.id).not.toBe(chatId)
  expect(fork.parent_chat_id).toBe(chatId)
  expect(fork.fork_message_id).toBe(t2.assistantMessageId)
  // The server copies the title as-is; the browser then rebinds it to the fork.
  expect(fork.title_encrypted).toBe(originalChatBefore.title_encrypted)
  const rebind = await rebound
  expect(rebind.ok()).toBe(true)
  const rebindBody = rebind.request().postDataJSON()
  expect(rebindBody.chat_id).toBe(fork.id)
  expect(rebindBody.messages).toHaveLength(4)
  for (const m of rebindBody.messages) expect(m.enc_version).toBe(3)

  // The app opens the fork: the path up to R2, nothing after, no branches.
  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(fork.id)
  const list = getMessageList(page)
  await expect(list.getByText(`Fork U1 ${suffix}`, { exact: true })).toBeVisible()
  await expect(list.getByText(`Fork U2 ${suffix}`, { exact: true })).toBeVisible()
  await expect(list.getByText(r2Text, { exact: true })).toBeVisible()
  await expect(list.getByText(`Fork U3 ${suffix}`, { exact: true })).toHaveCount(0)
  await expect(list.getByText(r3Text, { exact: true })).toHaveCount(0)
  await expect(list.locator('[data-message-id]')).toHaveCount(4)
  await expect(list.getByTestId('branch-navigator')).toHaveCount(0)

  // Server: 4 linear messages with new ids, rebound (new ciphertext), R2's copy active.
  const forkTree = await getMessageTree(page, token, fork.id)
  expect(forkTree.tree).toHaveLength(1)
  const forkNodes = flattenTree(forkTree.tree)
  expect(forkNodes).toHaveLength(4)
  for (const node of forkNodes) expect(node.children.length).toBeLessThanOrEqual(1)
  const originalNodes = new Map(flattenTree(originalBefore.tree).map((n) => [n.id, n]))
  const pathIds = [t1.userMessageId, t1.assistantMessageId, t2.userMessageId, t2.assistantMessageId]
  for (const node of forkNodes) expect(originalNodes.has(node.id), 'fork rows get new ids').toBe(false)
  const sourceCiphertexts = new Set(pathIds.map((id) => originalNodes.get(id)!.encrypted_content))
  for (const node of forkNodes) expect(sourceCiphertexts.has(node.encrypted_content), 'every copy is rebound to the fork').toBe(false)
  const leaf = forkNodes.find((n) => n.children.length === 0)!
  expect(forkTree.active_message_id).toBe(leaf.id)
  // The fork's title is rebound too.
  expect((await getChatData(page, token, fork.id)).title_encrypted).not.toBe(originalChatBefore.title_encrypted)
  void sibling

  // The original is untouched.
  const originalAfter = await getMessageTree(page, token, chatId)
  expect(flattenTree(originalAfter.tree).map((n) => n.id).sort()).toEqual([...originalNodes.keys()].sort())
  expect(originalAfter.active_message_id).toBe(originalBefore.active_message_id)
  expect((await getChatData(page, token, chatId)).active_message_id).toBe(originalChatBefore.active_message_id)

  // Sidebar: the fork is listed (and current) with its title and preview at once.
  const forkRow = sidebar(page).locator('button[aria-current="page"]')
  await expect(forkRow).toContainText(`Fork U1 ${suffix}`)
  await expect(forkRow).toContainText(r2Text)

  // Reopening the original shows it whole.
  await openChatById(page, chatId)
  await expect(getMessageList(page).getByText(r3Text, { exact: true })).toBeVisible()
  await expect(messageRow(page, t1.assistantMessageId).getByTestId('branch-navigator')).toContainText('1 / 2')
})

test('forking from the flow view and from a user message', async ({ page }) => {
  const suffix = uniqueSuffix()
  const { token, chatId, t2 } = await branchedChat(page, suffix)
  await switchToFlowView(page)
  const node = page.getByTestId('flow-view').locator(`[data-testid="flow-node"][data-message-id="${t2.userMessageId}"]`)
  const forked = page.waitForResponse((r) => r.url().includes(`/chats/${chatId}/fork`) && r.request().method() === 'POST')
  await node.getByRole('button', { name: 'Fork from here' }).click()
  const fork = await (await forked).json()
  const tree = await getMessageTree(page, token, fork.id)
  const nodes = flattenTree(tree.tree)
  expect(nodes.map((n) => n.sender)).toEqual(['user', 'assistant', 'user'])
  expect(tree.tree).toHaveLength(1)
  // The fork ends on the user message: its preview is that message.
  await expect(sidebar(page).locator('button[aria-current="page"]')).toContainText(`Fork U2 ${suffix}`)
  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(fork.id)
  await expect(page.getByTestId('flow-view').getByText(`Fork U3 ${suffix}`)).toHaveCount(0)
})

test('a duplicated chat is listed with its preview at once', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const turn = await sendMessageAndWaitForPersistence(page, `Dup U1 ${suffix}`)
  const reply = await replyText(page, turn.assistantMessageId!)

  const rows = sidebar(page).getByRole('listitem').filter({ hasText: `Dup U1 ${suffix}` })
  await expect(rows).toHaveCount(1)
  await rows.first().getByRole('button', { name: /^Actions for/ }).click()
  const duplicated = page.waitForResponse((r) => r.url().includes(`/chats/${chat.id}/duplicate`) && r.request().method() === 'POST')
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  const copy = await (await duplicated).json()
  await expect(rows).toHaveCount(2)
  for (const row of await rows.all()) await expect(row).toContainText(reply)
  await expect.poll(async () => (await getGraphSnapshot(page)).chatId).toBe(copy.id)

  // After a reload (nothing in memory) the copy reads from its own rebound ciphertext.
  await page.reload()
  await openChatById(page, copy.id)
  await expect(getMessageList(page).getByText(reply, { exact: true })).toBeVisible()
  await expect(getMessageList(page).getByText(`Dup U1 ${suffix}`, { exact: true })).toBeVisible()
})
