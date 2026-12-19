import { test, expect, Page } from './fixtures'
import {
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getMessageList,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessageAndWaitForPersistence,
  switchToFlowView,
  uniqueSuffix,
} from './helpers'

/**
 * The flow view.
 *
 * Editing is reached from a branched message's flow node ("Edit message"
 * opens the list view's inline editor on that message; the flow view's branch
 * cards only switch, regenerate, fork and delete).
 * A streaming sibling's tick-only content writes must render live in both the
 * flow node and its branch card.
 */

async function setupBranchedFlowView(page: Page, suffix: string) {
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const turn = await sendMessageAndWaitForPersistence(page, `U1 ${suffix}`)
  const rerolledId = (await rerollAndWait(page, turn.assistantMessageId!))!
  const rerolledText = ((await messageRow(page, rerolledId).textContent()) ?? '').match(/TEST_RESPONSE_\d+/)![0]
  await switchToFlowView(page)
  const flow = page.getByTestId('flow-view')
  await expect(flow.getByTestId('branch-row')).toHaveCount(1)
  await expect(flow.locator(`[data-testid="flow-node"][data-message-id="${rerolledId}"] article`).getByText(rerolledText)).toBeVisible()
  return { token, chat, flow, rerolledId, rerolledText, originalId: turn.assistantMessageId! }
}

test.describe('Flow view — branched message editing', () => {
  test('Edit on a branched message opens the inline editor', async ({ page }) => {
    test.skip(test.info().project.name === 'mobile', 'Flow view is desktop-focused')
    const { flow, rerolledId, rerolledText } = await setupBranchedFlowView(page, uniqueSuffix())

    const node = flow.locator(`[data-testid="flow-node"][data-message-id="${rerolledId}"]`)
    await node.getByRole('button', { name: 'Edit message' }).click()

    // The editor opens on that message (in the list view), seeded with its text.
    const editor = messageRow(page, rerolledId).getByRole('textbox', { name: 'Edit message' })
    await expect(editor).toBeVisible()
    await expect(editor).toHaveValue(rerolledText)
    await expect(messageRow(page, rerolledId).getByRole('button', { name: 'Save', exact: true })).toBeVisible()

    // Cancel closes it and the message is unchanged.
    await messageRow(page, rerolledId).getByRole('button', { name: 'Cancel' }).click()
    await expect(editor).toBeHidden()
    await expect(getMessageList(page).getByText(rerolledText, { exact: true })).toBeVisible()
  })
})

test.describe('Flow view — streaming content in branch cards', () => {
  test('streamingTick-only content writes render live in the focused card', async ({ page }) => {
    test.skip(test.info().project.name === 'mobile', 'Flow view is desktop-focused')
    const suffix = uniqueSuffix()
    const { flow, rerolledId } = await setupBranchedFlowView(page, suffix)

    // Drive the store the way the streaming handler does mid-reroll: mark
    // the node as streaming, then write content. Each write bumps only
    // streamingTick (never structuralVersion). A route mock can't pace a real
    // SSE body.
    const part1 = `STREAMPART_ALPHA_${suffix}`
    const part2 = `STREAMPART_BRAVO_${suffix}`
    await page.evaluate(({ id, content }) => {
      const state = (window as any).__e2eGetMessageGraphState()
      state.setStreaming({ active: true, nodeIds: new Set([id]) })
      state.updateNodeMessage(id, { content })
    }, { id: rerolledId, content: part1 })

    const card = flow.locator(`[data-testid="branch-card"][data-message-id="${rerolledId}"]`)
    const node = flow.locator(`[data-testid="flow-node"][data-message-id="${rerolledId}"] article`)
    await expect(card.getByText(part1)).toBeVisible()
    await expect(node.getByText(part1)).toBeVisible()
    expect(await page.evaluate(() => (window as any).__e2eGetMessageGraphState().streaming.active), 'assertion must happen mid-stream').toBe(true)

    await page.evaluate(({ id, content }) => {
      (window as any).__e2eGetMessageGraphState().updateNodeMessage(id, { content })
    }, { id: rerolledId, content: `${part1} ${part2}` })
    await expect(card.getByText(new RegExp(part2))).toBeVisible()
    await expect(node.getByText(new RegExp(part2))).toBeVisible()

    await page.evaluate(() => {
      (window as any).__e2eGetMessageGraphState().setStreaming({ active: false, nodeIds: new Set() })
    })
    await expect(node.getByText(new RegExp(part2))).toBeVisible()
    await expect(card.getByText(new RegExp(part2))).toBeVisible()
  })
})
