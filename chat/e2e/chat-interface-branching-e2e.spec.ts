import { test, expect, Page } from './fixtures'
import {
  ALT_MODEL_1,
  API_URL,
  authHeaders,
  branchLabel,
  buildSseStream,
  chooseDialogOption,
  clickMessageAction,
  clickMessageMenuItem,
  confirmDialog,
  createChat,
  enableTestModeHeaders,
  flattenTree,
  getAccessToken,
  getActiveMessageId,
  getChatMain,
  getGraphSnapshot,
  getMessageList,
  getMessageTree,
  installSlowSendStream,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessageAndWaitForPersistence,
  stopButton,
  submitMessage,
  getComposer,
  switchToDefaultView,
  switchToFlowView,
  switchToTreeView,
  uniqueSuffix,
  waitForGenerationToSettle,
} from './helpers'
import { closeChatSettings, openChatSettings, pickModel, settingsPanel } from './chat-test-utils'

/**
 * Branching in the chat interface: chats are created empty with
 * `POST /chats/`; the list view's version navigator (`n / total`), the flow
 * view's branch cards, the tree view's node detail panel, and the editor's
 * Save / Save as new branch.
 */

async function sendTurn(page: Page, text: string) {
  const ids = await sendMessageAndWaitForPersistence(page, text)
  expect(ids.userMessageId, `user store for "${text}"`).toBeTruthy()
  expect(ids.assistantMessageId, `assistant store for "${text}"`).toBeTruthy()
  return ids as { userMessageId: string; assistantMessageId: string }
}

async function rowText(page: Page, id: string) {
  return (await messageRow(page, id).textContent()) ?? ''
}

/** The rows' order in the list matches `ids` (DOM order). */
async function expectMessageOrderByIds(page: Page, ids: string[]) {
  const rendered = await getMessageList(page).locator('[data-message-id]').evaluateAll(
    (nodes) => nodes.map((n) => n.getAttribute('data-message-id')),
  )
  const positions = ids.map((id) => rendered.indexOf(id))
  for (const [i, pos] of positions.entries()) expect(pos, `message ${ids[i]} must be rendered`).toBeGreaterThanOrEqual(0)
  expect([...positions].sort((a, b) => a - b)).toEqual(positions)
}

/** Open the list-view editor on a message and fill it. */
async function openEditor(page: Page, messageId: string, text: string) {
  await clickMessageAction(page, messageId, 'Edit message')
  const editor = messageRow(page, messageId).getByRole('textbox', { name: 'Edit message' })
  await expect(editor).toBeVisible()
  await editor.fill(text)
  return editor
}

async function editAsNewBranch(page: Page, messageId: string, text: string) {
  await openEditor(page, messageId, text)
  const stored = page.waitForResponse((r) => r.url().includes('/messages/store') && r.request().method() === 'POST')
  await messageRow(page, messageId).getByRole('button', { name: 'Save as new branch' }).click()
  const body = await (await stored).json()
  await expect(getMessageList(page).getByText(text, { exact: true })).toBeVisible()
  return body.id as string
}

async function treeNodes(page: Page) {
  return page.getByTestId('tree-view').getByTestId('tree-node')
}

async function selectTreeNode(page: Page, messageId: string) {
  const node = page.getByTestId('tree-view').locator(`[data-testid="tree-node"][data-message-id="${messageId}"]`)
  await node.scrollIntoViewIfNeeded()
  await node.click()
  const detail = page.getByTestId('tree-node-detail')
  await expect(detail).toBeVisible()
  return detail
}

test.describe('Chat interface branching and message management', () => {
  test('default view covers branches, multi-model compare, edits and deletes', async ({ page }) => {
    test.setTimeout(150_000)
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const u1 = await sendTurn(page, `U1 ${suffix}`)
    const u2 = await sendTurn(page, `U2 ${suffix}`)
    const u3 = await sendTurn(page, `U3 ${suffix}`)

    // Multi-model compare: the selected model plus Mock/Alt-1.
    await openChatSettings(page, 'AI')
    await settingsPanel(page).getByRole('switch', { name: 'Compare replies' }).click()
    await pickModel(page, 'Add a model to compare', ALT_MODEL_1, settingsPanel(page))
    await expect(settingsPanel(page).getByRole('spinbutton', { name: ALT_MODEL_1, exact: true })).toBeVisible()
    await closeChatSettings(page)

    const input = getComposer(page)
    await input.fill(`U4 multi ${suffix}`)
    await submitMessage(page, input)
    const panel = page.getByTestId('multi-model-panel')
    await expect(panel.getByRole('heading', { name: 'Compare 2 replies' })).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByTestId('multi-model-card')).toHaveCount(2)
    const firstCardText = (await panel.getByTestId('multi-model-card').first().textContent()) ?? ''
    const chosen = firstCardText.match(/TEST_RESPONSE_\d+/)?.[0]
    expect(chosen).toBeTruthy()
    await panel.getByRole('button', { name: 'Use this reply' }).first().click()
    await expect(panel).toBeHidden({ timeout: 10_000 })
    await expect(getMessageList(page).getByText(chosen!, { exact: true })).toBeVisible()

    // Edit U2 as a new branch: the branch replaces U2's subtree on screen.
    const branchText = `U2 branch ${suffix}`
    const branchId = await editAsNewBranch(page, u2.userMessageId, branchText)
    await expect(getMessageList(page).getByText(`U3 ${suffix}`, { exact: true })).toBeHidden()
    expect(await branchLabel(page, branchId)).toBe('2 / 2')

    // Back to the original branch: U3 and everything after it return.
    await messageRow(page, branchId).getByRole('button', { name: 'Previous version' }).click()
    await expect(getMessageList(page).getByText(`U3 ${suffix}`, { exact: true })).toBeVisible()
    expect(await branchLabel(page, u2.userMessageId)).toBe('1 / 2')

    // Edit the third reply in place (it has replies of its own now, so it's
    // a branch edit only for user messages; an assistant leaf edits in place).
    const editedAssistant = `Edited response ${suffix}`
    await openEditor(page, u3.assistantMessageId, editedAssistant)
    const updated = page.waitForResponse((r) => r.url().includes(`/messages/${u3.assistantMessageId}`) && r.request().method() === 'PUT')
    await messageRow(page, u3.assistantMessageId).getByRole('button', { name: 'Save', exact: true }).click()
    expect((await updated).ok()).toBe(true)
    await expect(messageRow(page, u3.assistantMessageId).getByText(editedAssistant)).toBeVisible()

    // Delete only U3: its reply moves up under R2.
    await clickMessageMenuItem(page, u3.userMessageId, 'Delete message')
    await confirmDialog(page, 'Delete')
    await chooseDialogOption(page, 'Only this message')
    await expect(getMessageList(page).getByText(`U3 ${suffix}`, { exact: true })).toHaveCount(0)
    await expect(getMessageList(page).getByText(editedAssistant)).toBeVisible()
    await expectMessageOrderByIds(page, [u1.userMessageId, u1.assistantMessageId, u2.userMessageId, u2.assistantMessageId, u3.assistantMessageId])
    expect(await branchLabel(page, u2.userMessageId)).toBe('1 / 2')

    // The server agrees: R3 now hangs off R2.
    const tree = await getMessageTree(page, token, chat.id)
    const r3 = flattenTree(tree.tree).find((n) => n.id === u3.assistantMessageId)
    expect(r3?.parent_message_id).toBe(u2.assistantMessageId)

    // A final reroll still works on the reshaped branch.
    const leafId = (await getGraphSnapshot(page)).activeLeafId!
    const rerolled = await rerollAndWait(page, leafId)
    expect(rerolled).toBeTruthy()
  })

  test('flow view shows branch cards and branch deletion', async ({ page }) => {
    test.setTimeout(120_000)
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    await sendTurn(page, `Flow U1 ${suffix}`)
    const u2 = await sendTurn(page, `Flow U2 ${suffix}`)
    await sendTurn(page, `Flow U3 ${suffix}`)
    const branchText = `Flow U2 branch ${suffix}`
    const branchId = await editAsNewBranch(page, u2.userMessageId, branchText)

    await switchToFlowView(page)
    const flow = page.getByTestId('flow-view')
    const row = flow.getByTestId('branch-row')
    await expect(row).toHaveCount(1)
    await expect(row.getByTestId('branch-count')).toHaveText(/2 Branches/)
    await expect(row.getByTestId('branch-card')).toHaveCount(2)
    await expect(flow.getByText(`Flow U3 ${suffix}`)).toHaveCount(0)

    // Switch to the original branch, then back to the edit.
    await row.getByRole('button', { name: 'Switch to branch 1' }).click()
    await expect(flow.getByText(`Flow U3 ${suffix}`, { exact: true })).toBeVisible()
    await expect.poll(() => getActiveMessageId(page, token, chat.id)).not.toBe(branchId)
    await row.getByRole('button', { name: 'Switch to branch 2' }).click()
    await expect(flow.getByText(`Flow U3 ${suffix}`, { exact: true })).toHaveCount(0)
    await expect.poll(() => getActiveMessageId(page, token, chat.id)).toBe(branchId)

    // The flow survives a round trip through the list view.
    await switchToDefaultView(page)
    await switchToFlowView(page)
    await expect(flow.getByTestId('branch-row')).toHaveCount(1)
    await expect(flow.getByRole('button', { name: 'Current branch 2' })).toBeVisible()

    // Delete every other branch: the branch row disappears.
    await flow.getByTestId('branch-row').getByRole('button', { name: /Delete branches/ }).click()
    await page.getByRole('menuitem', { name: 'Delete all other branches' }).click()
    await confirmDialog(page, /^(Delete|OK)/)
    await expect(flow.getByTestId('branch-row')).toHaveCount(0)
    const tree = await getMessageTree(page, token, chat.id)
    expect(flattenTree(tree.tree).some((n) => n.id === u2.userMessageId)).toBe(false)
  })

  test('tree view supports cascade deletes and navigation', async ({ page }) => {
    test.setTimeout(120_000)
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const u1 = await sendTurn(page, `Tree U1 ${suffix}`)
    const u2 = await sendTurn(page, `Tree U2 ${suffix}`)
    const u3 = await sendTurn(page, `Tree U3 ${suffix}`)
    const branchId = await editAsNewBranch(page, u2.userMessageId, `Tree U2 branch ${suffix}`)
    await messageRow(page, branchId).getByRole('button', { name: 'Previous version' }).click()
    await expect(getMessageList(page).getByText(`Tree U3 ${suffix}`, { exact: true })).toBeVisible()
    await expectMessageOrderByIds(page, [u1.userMessageId, u1.assistantMessageId, u2.userMessageId, u2.assistantMessageId, u3.userMessageId, u3.assistantMessageId])

    // The order and the version label survive a reload.
    await page.reload()
    await openChatById(page, chat.id)
    await expectMessageOrderByIds(page, [u1.userMessageId, u1.assistantMessageId, u2.userMessageId, u2.assistantMessageId, u3.userMessageId, u3.assistantMessageId])
    expect(await branchLabel(page, u2.userMessageId)).toBe('1 / 2')

    await switchToTreeView(page)
    const nodes = await treeNodes(page)
    await expect(nodes).toHaveCount(7)

    // Cascade-delete R2: it, U3 and R3 go.
    const detail = await selectTreeNode(page, u2.assistantMessageId)
    await detail.getByRole('button', { name: 'Delete' }).click()
    await confirmDialog(page, 'Delete')
    await chooseDialogOption(page, 'This message and everything after it')
    await expect(nodes).toHaveCount(4)
    await expect(page.getByTestId('app-dialog')).toBeHidden()

    // Navigate: the branch is off the active path; switch to it.
    const branchDetail = await selectTreeNode(page, branchId)
    await branchDetail.getByRole('button', { name: 'Switch to this branch' }).click()
    await expect(page.getByTestId('tree-view').locator(`[data-message-id="${branchId}"]`)).toHaveAttribute('data-active', 'true')
    await expect.poll(() => getActiveMessageId(page, token, chat.id)).toBe(branchId)
  })

  test('cascade delete in tree view reflects in default view', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    await sendTurn(page, `XV1 ${suffix}`)
    const u2 = await sendTurn(page, `XV2 ${suffix}`)
    const u3 = await sendTurn(page, `XV3 ${suffix}`)
    const resp2 = await rowText(page, u2.assistantMessageId)
    const resp3 = (await rowText(page, u3.assistantMessageId)).match(/TEST_RESPONSE_\d+/)![0]

    await switchToTreeView(page)
    const nodes = await treeNodes(page)
    await expect(nodes).toHaveCount(6)
    const detail = await selectTreeNode(page, u3.userMessageId)
    await detail.getByRole('button', { name: 'Delete' }).click()
    await confirmDialog(page, 'Delete')
    await chooseDialogOption(page, 'This message and everything after it')
    await expect(nodes).toHaveCount(4)

    await switchToDefaultView(page)
    const list = getMessageList(page)
    await expect(list.getByText(`XV2 ${suffix}`, { exact: true })).toBeVisible()
    await expect(list.getByText(resp2.match(/TEST_RESPONSE_\d+/)![0], { exact: true })).toBeVisible()
    await expect(list.getByText(`XV3 ${suffix}`, { exact: true })).toHaveCount(0)
    await expect(list.getByText(resp3, { exact: true })).toHaveCount(0)
    expect(await getActiveMessageId(page, token, chat.id), 'active_message_id should point to the surviving second reply').toBe(u2.assistantMessageId)
  })

  test('tree view shows all descendants across branches', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const a1 = await sendTurn(page, `DA1 ${suffix}`)
    await sendTurn(page, `DA2 ${suffix}`)
    await sendTurn(page, `DA3 ${suffix}`)
    // A real branch: regenerate the first reply.
    const rerollId = await rerollAndWait(page, a1.assistantMessageId)
    expect(rerollId).toBeTruthy()

    await switchToTreeView(page)
    const nodes = await treeNodes(page)
    // 6 linear nodes + the reroll sibling.
    await expect(nodes).toHaveCount(7)
    await expect(page.getByTestId('tree-view').locator('[data-testid="tree-node"][data-active="true"]')).toHaveCount(2)

    // The original first reply (and its whole subtree) is one click away.
    const detail = await selectTreeNode(page, a1.assistantMessageId)
    await detail.getByRole('button', { name: 'Switch to this branch' }).click()
    await expect(page.getByTestId('tree-view').locator('[data-testid="tree-node"][data-active="true"]')).toHaveCount(6)
  })

  test('reroll response creates sibling visible in tree view', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    const turn = await sendTurn(page, `RR1 ${suffix}`)
    await rerollAndWait(page, turn.assistantMessageId)
    await switchToTreeView(page)
    await expect(await treeNodes(page)).toHaveCount(3)
  })

  test('edit during streaming does not corrupt state', async ({ page }) => {
    const suffix = uniqueSuffix()
    await installSlowSendStream(page, { chunks: 30, intervalMs: 150 })
    await page.route('**/api/chat/models/utilization', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const first = await sendMessageAndWaitForPersistence(page, `SE1 ${suffix}`, { timeoutMs: 30_000 })
    const input = getComposer(page)
    await input.fill(`SE2 ${suffix}`)
    await submitMessage(page, input)
    await expect(stopButton(page)).toBeVisible()

    // While a reply streams, editing is off (the row's actions are disabled).
    const row = messageRow(page, first.userMessageId!)
    await row.hover()
    await expect(row.getByRole('button', { name: 'Edit message' })).toBeDisabled()

    await waitForGenerationToSettle(page, 30_000)
    await expect(row.getByText(`SE1 ${suffix}`, { exact: true })).toBeVisible()
    // Now an edit can be opened and cancelled without changing anything.
    await clickMessageAction(page, first.userMessageId!, 'Edit message')
    await row.getByRole('textbox', { name: 'Edit message' }).fill(`SE1 ${suffix} edited`)
    await row.getByRole('button', { name: 'Cancel' }).click()
    await expect(row.getByText(`SE1 ${suffix}`, { exact: true })).toBeVisible()
    const tree = await getMessageTree(page, token, chat.id)
    expect(flattenTree(tree.tree)).toHaveLength(4)
    expect(tree.tree).toHaveLength(1)
  })

  test('cross-view consistency after operations', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    await sendTurn(page, `VS1 ${suffix}`)
    const t2 = await sendTurn(page, `VS2 ${suffix}`)
    const resp2 = (await rowText(page, t2.assistantMessageId)).match(/TEST_RESPONSE_\d+/)![0]
    const flow = page.getByTestId('flow-view')
    const list = getMessageList(page)

    await switchToFlowView(page)
    await expect(flow.getByText(`VS1 ${suffix}`, { exact: true })).toBeVisible()
    await expect(flow.getByText(`VS2 ${suffix}`, { exact: true })).toBeVisible()

    await switchToDefaultView(page)
    await expect(list.getByText(`VS1 ${suffix}`, { exact: true })).toBeVisible()
    await expect(list.getByText(`VS2 ${suffix}`, { exact: true })).toBeVisible()

    await switchToTreeView(page)
    await expect(await treeNodes(page)).toHaveCount(4)

    await switchToDefaultView(page)
    await expect(list.getByText(`VS1 ${suffix}`, { exact: true })).toBeVisible()
    await expect(list.getByText(resp2, { exact: true })).toBeVisible()
  })

  test('rapid reroll does not create duplicate responses', async ({ page }) => {
    const suffix = uniqueSuffix()
    const sends = await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    const turn = await sendTurn(page, `RPR1 ${suffix}`)

    const row = messageRow(page, turn.assistantMessageId)
    await row.hover()
    const reroll = row.getByRole('button', { name: 'Regenerate response' })
    await expect(reroll).toBeVisible()
    const results = await Promise.allSettled([reroll.click({ timeout: 3000 }), reroll.click({ timeout: 3000 })])
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true)
    await waitForGenerationToSettle(page)

    const leaf = (await getGraphSnapshot(page)).activeLeafId!
    const label = await branchLabel(page, leaf)
    const [, total] = label.split(' / ').map(Number)
    expect(total).toBeGreaterThanOrEqual(2)
    expect(total).toBeLessThanOrEqual(3)
    // Every regenerate that went out produced exactly one stored sibling.
    const rerolls = await page.request.get(`${API_URL}/messages/${turn.assistantMessageId}/rerolls`, { headers: authHeaders(token) })
    const body = await rerolls.json()
    expect(body.rerolls.length).toBe(total)
    expect(sends.count()).toBe(1 + (total - 1))
  })

  test('reroll creates branch indicator and switching preserves original', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    const turn = await sendTurn(page, `RSW1 ${suffix}`)
    const original = (await rowText(page, turn.assistantMessageId)).match(/TEST_RESPONSE_\d+/)![0]

    const rerolledId = (await rerollAndWait(page, turn.assistantMessageId))!
    expect(await branchLabel(page, rerolledId)).toBe('2 / 2')
    await messageRow(page, rerolledId).getByRole('button', { name: 'Previous version' }).click()
    await expect.poll(() => getActiveMessageId(page, token, chat.id)).toBe(turn.assistantMessageId)
    await expect(getMessageList(page).getByText(original, { exact: true })).toBeVisible()
  })

  test('chat switch during send does not leak optimistic nodes into another chat', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    let first = true
    await page.route('**/api/chat/messages/send', async (route) => {
      if (first) {
        first = false
        await new Promise((r) => setTimeout(r, 1500))
      }
      await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [`Delayed response ${suffix}`] }) }).catch(() => null)
    })
    const token = await getAccessToken(page)
    const chatA = await createChat(page, token)
    const chatB = await createChat(page, token)

    await openChatById(page, chatA.id)
    const message = `Switch race message ${suffix}`
    const input = getComposer(page)
    await input.fill(message)
    await submitMessage(page, input)
    await expect(getMessageList(page).getByText(message, { exact: true })).toBeVisible({ timeout: 5000 })

    await openChatById(page, chatB.id)
    await page.waitForTimeout(2500)
    await expect(getChatMain(page).getByText(message)).toHaveCount(0)
    await expect(getComposer(page)).toHaveValue('')
    await expect(getChatMain(page).getByText(`Delayed response ${suffix}`)).toHaveCount(0)

    expect(await getActiveMessageId(page, token, chatA.id)).toBeTruthy()
    expect(await getActiveMessageId(page, token, chatB.id)).toBeNull()
  })

  test('branch controls survive hard reload after reroll hydration', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    const turn = await sendTurn(page, `Reload branch ${suffix}`)
    const original = (await rowText(page, turn.assistantMessageId)).match(/TEST_RESPONSE_\d+/)![0]
    const rerolledId = (await rerollAndWait(page, turn.assistantMessageId))!
    expect(await branchLabel(page, rerolledId)).toBe('2 / 2')

    await page.reload({ waitUntil: 'domcontentloaded' })
    await openChatById(page, chat.id)
    await expect(messageRow(page, rerolledId).getByTestId('branch-navigator')).toBeVisible({ timeout: 15_000 })
    await messageRow(page, rerolledId).getByRole('button', { name: 'Previous version' }).click()
    await expect(getMessageList(page).getByText(original, { exact: true })).toBeVisible({ timeout: 15_000 })

    const activeAfterSwitch = await getActiveMessageId(page, token, chat.id)
    const lastDisplayed = await getMessageList(page).locator('[data-message-id]').last().getAttribute('data-message-id')
    expect(activeAfterSwitch).toBe(lastDisplayed)

    await switchToFlowView(page)
    await expect(page.getByTestId('flow-view').getByText(original, { exact: true }).first()).toBeVisible()

    await switchToTreeView(page)
    const node = page.getByTestId('tree-view').locator(`[data-message-id="${turn.assistantMessageId}"]`)
    await expect(node).toHaveAttribute('data-active', 'true')
    await expect(node).toHaveAttribute('aria-label', new RegExp(original))
  })

  test('same-chat reopen rehydrates sibling branches after rebuild', async ({ page }) => {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    const other = await createChat(page, token)
    await openChatById(page, chat.id)
    const turn = await sendTurn(page, `Sibling reload ${suffix}`)
    const original = (await rowText(page, turn.assistantMessageId)).match(/TEST_RESPONSE_\d+/)![0]
    const rerolledId = (await rerollAndWait(page, turn.assistantMessageId))!
    await expect(messageRow(page, rerolledId).getByTestId('branch-navigator')).toBeVisible()

    // Leave and reopen the chat: the graph is rebuilt from the server.
    await openChatById(page, other.id)
    await openChatById(page, chat.id)
    await expect(messageRow(page, rerolledId).getByTestId('branch-navigator')).toBeVisible({ timeout: 15_000 })
    await messageRow(page, rerolledId).getByRole('button', { name: 'Previous version' }).click()
    await expect(getMessageList(page).getByText(original, { exact: true })).toBeVisible()
  })
})

// ---------------------------------------------------------------------------
// Chat switch during a send
// ---------------------------------------------------------------------------

test('chat switch during send persists reply and branch shape', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  let sendCount = 0
  await page.route('**/api/chat/messages/send', async (route) => {
    sendCount += 1
    const n = sendCount
    if (n === 1) await new Promise((r) => setTimeout(r, 2000))
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [`Delayed reply ${n} ${suffix}`] }) }).catch(() => null)
  })
  const token = await getAccessToken(page)
  const chatA = await createChat(page, token)
  const chatB = await createChat(page, token)

  // 1. Send in chat A (the reply is delayed 2s).
  await openChatById(page, chatA.id)
  const userMsg = `SwitchMsg ${suffix}`
  const input = getComposer(page)
  await input.fill(userMsg)
  await submitMessage(page, input)
  await expect(getMessageList(page).getByText(userMsg, { exact: true })).toBeVisible({ timeout: 5000 })
  await expect(stopButton(page)).toBeVisible()

  // 2. Switch to chat B before the reply arrives.
  await openChatById(page, chatB.id)
  await expect(getChatMain(page).getByText(userMsg, { exact: true })).toHaveCount(0)

  // 3. The reply is still stored for chat A.
  await expect.poll(async () => {
    const tree = await getMessageTree(page, token, chatA.id)
    return flattenTree(tree.tree).some((n) => n.sender === 'assistant')
  }, { timeout: 20_000 }).toBe(true)
  await openChatById(page, chatA.id)
  await expect(getMessageList(page).getByText(`Delayed reply 1 ${suffix}`)).toBeVisible({ timeout: 20_000 })

  // 4. Linear: user -> assistant, and the active pointer is the leaf.
  const tree = await getMessageTree(page, token, chatA.id)
  const all = flattenTree(tree.tree)
  expect(all).toHaveLength(2)
  expect(tree.tree).toHaveLength(1)
  const activeId = await getActiveMessageId(page, token, chatA.id)
  const activeNode = all.find((n) => n.id === activeId)
  expect(activeNode?.sender).toBe('assistant')
  expect(activeNode?.children ?? []).toHaveLength(0)
})

test('same-chat triggers reject cross-chat parent_message_id via store endpoint', async ({ page }) => {
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chatA = await createChat(page, token)
  const chatB = await createChat(page, token)
  await openChatById(page, chatA.id)
  const turn = await sendTurn(page, `CrossChat1 ${suffix}`)

  const storeRes = await page.request.post(`${API_URL}/messages/store`, {
    headers: authHeaders(token),
    data: {
      chat_id: chatB.id,
      sender: 'user',
      encrypted_content: 'Y3Jvc3MtY2hhdC10ZXN0',
      iv: 'aXYtdGVzdC0xMjM0',
      salt: '',
      enc_version: 3,
      parent_message_id: turn.userMessageId,
    },
  })
  expect(storeRes.status(), 'Cross-chat parent_message_id should be rejected').toBe(400)
})
