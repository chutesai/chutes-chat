import { test, expect, Page } from './fixtures'
import {
  assertSingleRootTree,
  branchLabel,
  createChat,
  enableTestModeHeaders,
  flattenTree,
  getAccessToken,
  getGraphSnapshot,
  getMessageList,
  getMessageTree,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessageAndWaitForPersistence,
  switchToDefaultView,
  switchToTreeView,
  uniqueSuffix,
  waitForGenerationToSettle,
} from './helpers'

/**
 * Every reroll stores its reply with a real parent_message_id and never
 * splits the tree into a second root, whatever happened before it (branch
 * switches, a chat reopen, the tree view's full load, rapid clicks, long
 * chats, many siblings).
 */

interface StoreCapture {
  sender: string
  parent_message_id: string | null
  is_reroll: boolean
}

async function setupStoreInterceptor(page: Page) {
  const captures: StoreCapture[] = []
  await page.route('**/api/chat/messages/store', async (route) => {
    if (route.request().method() === 'POST') {
      try {
        const body = route.request().postDataJSON()
        captures.push({ sender: body?.sender ?? 'unknown', parent_message_id: body?.parent_message_id ?? null, is_reroll: body?.is_reroll ?? false })
      } catch { /* ignore */ }
    }
    await route.fallback()
  })
  return captures
}

function expectRerollStoresHaveParents(captures: StoreCapture[], label: string) {
  const rerolls = captures.filter((c) => c.sender === 'assistant')
  expect(rerolls.length, `${label}: the reroll must store a reply`).toBeGreaterThan(0)
  for (const cap of rerolls) {
    expect(cap.parent_message_id, `${label}: reroll store sent parent_message_id=${cap.parent_message_id}`).toBeTruthy()
  }
}

async function freshChat(page: Page) {
  await enableTestModeHeaders(page)
  const captures = await setupStoreInterceptor(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  return { token, chat, captures }
}

async function send(page: Page, text: string) {
  const ids = await sendMessageAndWaitForPersistence(page, text)
  return ids as { userMessageId: string; assistantMessageId: string }
}

test.describe('Reroll tree integrity', () => {
  test('reroll after branch switch preserves tree structure (no new root)', async ({ page }) => {
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)
    const rerolled = (await rerollAndWait(page, t1.assistantMessageId))!
    expect(await branchLabel(page, rerolled)).toBe('2 / 2')

    await messageRow(page, rerolled).getByRole('button', { name: 'Previous version' }).click()
    await expect(messageRow(page, t1.assistantMessageId)).toBeVisible()

    captures.length = 0
    await rerollAndWait(page, t1.assistantMessageId)
    expectRerollStoresHaveParents(captures, 'reroll after branch switch')
    const tree = await assertSingleRootTree(page, token, chat.id)
    expect(flattenTree(tree.tree).filter((n) => n.parent_message_id === t1.userMessageId)).toHaveLength(3)
  })

  test('reroll on non-active branch does not create orphan root', async ({ page }) => {
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)
    await send(page, `U2 ${suffix}`)

    captures.length = 0
    await rerollAndWait(page, t1.assistantMessageId)
    expectRerollStoresHaveParents(captures, 'reroll of a non-leaf reply')
    const reroll = captures.find((c) => c.sender === 'assistant')
    expect(reroll?.parent_message_id).toBe(t1.userMessageId)
    await assertSingleRootTree(page, token, chat.id, 'Reroll must not create additional root nodes')
  })

  test('reroll immediately after chat reopen before full hydration', async ({ page }) => {
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const other = await createChat(page, token)
    const t1 = await send(page, `U1 ${suffix}`)
    await send(page, `U2 ${suffix}`)
    await rerollAndWait(page, t1.assistantMessageId)

    await openChatById(page, other.id)
    await openChatById(page, chat.id)
    const leaf = (await getGraphSnapshot(page)).activeLeafId!
    await expect(messageRow(page, leaf)).toBeVisible()

    captures.length = 0
    await rerollAndWait(page, leaf)
    expectRerollStoresHaveParents(captures, 'reroll after reopen')
    await assertSingleRootTree(page, token, chat.id, 'Reroll after reopen must not create a new tree')
  })

  test('rapid double-reroll — second is rejected or both have correct parent', async ({ page }) => {
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)

    captures.length = 0
    const rerolled1 = (await rerollAndWait(page, t1.assistantMessageId))!
    // Immediately regenerate the new reply.
    const row = messageRow(page, rerolled1)
    await row.hover()
    const button = row.getByRole('button', { name: 'Regenerate response' })
    if (await button.isVisible({ timeout: 2000 }).catch(() => false)) {
      await button.click()
      await waitForGenerationToSettle(page)
    }
    expectRerollStoresHaveParents(captures, 'rapid reroll')
    for (const cap of captures.filter((c) => c.sender === 'assistant')) expect(cap.parent_message_id).toBe(t1.userMessageId)
    await assertSingleRootTree(page, token, chat.id, 'Rapid double-reroll must not split the tree')
  })

  test('tree view loadFullTree then reroll — parent not corrupted', async ({ page }) => {
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)
    await send(page, `U2 ${suffix}`)
    await rerollAndWait(page, t1.assistantMessageId)

    await switchToTreeView(page)
    // U1, R1 and its reroll, U2, R2.
    await expect(page.getByTestId('tree-view').getByTestId('tree-node')).toHaveCount(5)
    await switchToDefaultView(page)

    const leaf = (await getGraphSnapshot(page)).activeLeafId!
    await expect(messageRow(page, leaf)).toBeVisible()
    captures.length = 0
    await rerollAndWait(page, leaf)
    expectRerollStoresHaveParents(captures, 'reroll after the tree view')
    await assertSingleRootTree(page, token, chat.id, 'Reroll after tree view + default view must not split tree')
  })
})

test.describe('High-volume reroll stress tests', () => {
  test('15 consecutive rerolls on same message preserve single tree', async ({ page }) => {
    test.setTimeout(180_000)
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)

    const rerollCount = 15
    let last = t1.assistantMessageId
    for (let i = 0; i < rerollCount; i++) {
      captures.length = 0
      last = (await rerollAndWait(page, last))!
      expectRerollStoresHaveParents(captures, `reroll ${i + 1}/${rerollCount}`)
    }
    expect(await branchLabel(page, last)).toBe(`${rerollCount + 1} / ${rerollCount + 1}`)
    await assertSingleRootTree(page, token, chat.id, `${rerollCount} consecutive rerolls must not create new root nodes`)
  })

  test('deep conversation (10 exchanges) with rerolls at leaf and mid-depth', async ({ page }) => {
    test.setTimeout(180_000)
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const turns: Array<{ userMessageId: string; assistantMessageId: string }> = []
    for (let i = 0; i < 10; i++) turns.push(await send(page, `Msg${i + 1} ${suffix}`))

    captures.length = 0
    await rerollAndWait(page, turns[9].assistantMessageId)
    expectRerollStoresHaveParents(captures, 'leaf reroll')

    // The mid-depth reply may be virtualized out of the DOM: scroll up to it.
    const list = getMessageList(page)
    for (let attempt = 0; attempt < 12; attempt++) {
      if (await messageRow(page, turns[4].assistantMessageId).isVisible().catch(() => false)) break
      await list.evaluate((el) => { el.scrollBy({ top: -600 }) })
      await page.waitForTimeout(150)
    }
    captures.length = 0
    await rerollAndWait(page, turns[4].assistantMessageId)
    expectRerollStoresHaveParents(captures, 'mid-depth reroll')
    expect(captures.find((c) => c.sender === 'assistant')?.parent_message_id).toBe(turns[4].userMessageId)
    await assertSingleRootTree(page, token, chat.id, 'Rerolls at multiple depths must not split tree')
  })

  test('reroll with branch switching across 10 siblings', async ({ page }) => {
    test.setTimeout(180_000)
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const t1 = await send(page, `U1 ${suffix}`)

    const siblingCount = 10
    let current = t1.assistantMessageId
    for (let i = 0; i < siblingCount; i++) current = (await rerollAndWait(page, current))!
    expect(await branchLabel(page, current)).toBe(`${siblingCount + 1} / ${siblingCount + 1}`)

    for (let i = 0; i < 5; i++) {
      const leaf = (await getGraphSnapshot(page)).activeLeafId!
      const prev = messageRow(page, leaf).getByRole('button', { name: 'Previous version' })
      await prev.click()
      await expect.poll(async () => (await getGraphSnapshot(page)).activeLeafId).not.toBe(leaf)
    }
    const leaf = (await getGraphSnapshot(page)).activeLeafId!
    expect(await branchLabel(page, leaf)).toBe(`${siblingCount + 1 - 5} / ${siblingCount + 1}`)

    captures.length = 0
    await rerollAndWait(page, leaf)
    expectRerollStoresHaveParents(captures, 'reroll after navigating 10 siblings')
    await assertSingleRootTree(page, token, chat.id, 'Reroll after navigating 10+ siblings must not split tree')
    const tree = await getMessageTree(page, token, chat.id)
    expect(flattenTree(tree.tree).filter((n) => n.parent_message_id === t1.userMessageId)).toHaveLength(siblingCount + 2)
  })

  test('alternating send and reroll 8 times maintains tree integrity', async ({ page }) => {
    test.setTimeout(180_000)
    const suffix = uniqueSuffix()
    const { token, chat, captures } = await freshChat(page)
    const rounds = 8
    for (let i = 0; i < rounds; i++) {
      const turn = await send(page, `Round${i + 1} ${suffix}`)
      captures.length = 0
      await rerollAndWait(page, turn.assistantMessageId)
      expectRerollStoresHaveParents(captures, `round ${i + 1}/${rounds}`)
    }
    const tree = await getMessageTree(page, token, chat.id)
    expect(tree.tree.length, `${rounds} send+reroll rounds must not create new roots`).toBe(1)
    expect(flattenTree(tree.tree).length, `${rounds} x (user + original reply + rerolled reply)`).toBe(rounds * 3)
  })
})
