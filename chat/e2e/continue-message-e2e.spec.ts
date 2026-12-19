import { test, expect, Page } from './fixtures'
import {
  buildSseStream,
  clickMessageAction,
  clickMessageMenuItem,
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getComposer,
  getMessageList,
  messageRow,
  openChatById,
  sendMessageAndWaitForPersistence,
  submitMessage,
  switchToFlowView,
  switchToTreeView,
  uniqueSuffix,
  waitForGenerationToSettle,
} from './helpers'

/**
 * Continuing a reply. The controls: in the list view "Continue response"
 * continues through the API (`continue_final_message`) and the "More actions"
 * menu has "Continue (as a new turn)" (the ephemeral "Continue your last
 * response." prompt); the flow view has a two-option Continue menu; the tree
 * view's detail panel has Continue (API).
 */

async function setupContinueRoutes(page: Page) {
  const base = await enableTestModeHeaders(page)
  const continueApiPayloads: any[] = []
  const continuePromptPayloads: any[] = []
  const updatePayloads: any[] = []
  const userStores: any[] = []

  await page.route('**/api/chat/messages/send', async (route) => {
    const payload = route.request().postDataJSON()
    if (payload?.continue_final_message) {
      continueApiPayloads.push(payload)
      await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [' CONTINUED_API'] }) })
      return
    }
    const last = payload?.message_history?.slice(-1)[0]
    const isPromptContinue = String(payload?.message || '').includes('Continue your last response')
      || (last?.role === 'user' && String(last?.content || '').includes('Continue your last response'))
    if (isPromptContinue) {
      continuePromptPayloads.push(payload)
      await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [' CONTINUED_PROMPT'] }) })
      return
    }
    await route.fallback()
  })
  await page.route('**/api/chat/messages/*', async (route) => {
    const request = route.request()
    if (request.method() === 'PUT') updatePayloads.push(request.postDataJSON())
    if (request.method() === 'POST' && request.url().endsWith('/messages/store') && request.postDataJSON()?.sender === 'user') {
      userStores.push(request.postDataJSON())
    }
    await route.fallback()
  })
  return { ...base, continueApiPayloads, continuePromptPayloads, updatePayloads, userStores }
}

async function openFreshChat(page: Page) {
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  return { token, chat }
}

async function sendAndGetReply(page: Page, text: string) {
  const ids = await sendMessageAndWaitForPersistence(page, text)
  const responseText = ((await messageRow(page, ids.assistantMessageId!).textContent()) ?? '').match(/TEST_RESPONSE_\d+/)![0]
  return { ...ids, responseText } as { userMessageId: string; assistantMessageId: string; responseText: string }
}

test.describe('Continue Message', () => {
  test('API continue: click sends continue_final_message and appends content', async ({ page }) => {
    const { continueApiPayloads, updatePayloads } = await setupContinueRoutes(page)
    await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Tell me a story')

    const updated = page.waitForResponse((r) => r.url().includes(`/messages/${reply.assistantMessageId}`) && r.request().method() === 'PUT')
    await clickMessageAction(page, reply.assistantMessageId, 'Continue response')
    await expect.poll(() => continueApiPayloads.length).toBeGreaterThan(0)
    expect(continueApiPayloads[0].continue_final_message).toBe(true)
    await expect(messageRow(page, reply.assistantMessageId).getByText(/CONTINUED_API/)).toBeVisible({ timeout: 15_000 })
    expect((await updated).ok()).toBe(true)
    expect(updatePayloads[0].encrypted_content).toBeTruthy()
    expect(updatePayloads[0].enc_version).toBe(3)
    expect(JSON.stringify(updatePayloads[0])).not.toContain('CONTINUED_API')
  })

  test('Prompt continue: the menu sends an ephemeral user message', async ({ page }) => {
    const { continuePromptPayloads, continueApiPayloads, userStores } = await setupContinueRoutes(page)
    await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Tell me something')
    const storesBefore = userStores.length

    await clickMessageMenuItem(page, reply.assistantMessageId, 'Continue (as a new turn)')
    await expect.poll(() => continuePromptPayloads.length).toBeGreaterThan(0)
    expect(continuePromptPayloads[0].continue_final_message).toBeFalsy()
    const lastHistoryEntry = continuePromptPayloads[0].message_history?.slice(-1)[0]
    expect(lastHistoryEntry?.role).toBe('user')
    expect(lastHistoryEntry?.content).toContain('Continue your last response')

    await expect(messageRow(page, reply.assistantMessageId).getByText(/CONTINUED_PROMPT/)).toBeVisible({ timeout: 15_000 })
    await waitForGenerationToSettle(page)
    // The ephemeral user turn is never stored, and it wasn't an API continue.
    expect(userStores.length).toBe(storesBefore)
    expect(continueApiPayloads.length).toBe(0)
    await expect(getMessageList(page).getByText('Continue your last response.')).toHaveCount(0)
  })

  test('continue button is not shown on user messages', async ({ page }) => {
    await setupContinueRoutes(page)
    await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Hello there')
    const userRow = messageRow(page, reply.userMessageId)
    await userRow.hover()
    await expect(userRow.getByRole('button', { name: 'Edit message' })).toBeVisible()
    await expect(userRow.getByRole('button', { name: 'Continue response' })).toHaveCount(0)
    await userRow.getByRole('button', { name: 'More actions' }).click()
    await expect(userRow.getByRole('menuitem', { name: /Continue/ })).toHaveCount(0)
  })

  test('original content is preserved after continue', async ({ page }) => {
    await setupContinueRoutes(page)
    await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Tell me something')
    await clickMessageAction(page, reply.assistantMessageId, 'Continue response')
    const row = messageRow(page, reply.assistantMessageId)
    await expect(row.getByText(/CONTINUED_API/)).toBeVisible({ timeout: 15_000 })
    await expect(row).toContainText(reply.responseText)
  })

  test('both continue options are offered on the last reply', async ({ page }) => {
    await setupContinueRoutes(page)
    await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Say something')
    const row = messageRow(page, reply.assistantMessageId)
    await row.hover()
    await expect(row.getByRole('button', { name: 'Continue response' })).toBeVisible()
    await row.getByRole('button', { name: 'More actions' }).click()
    await expect(row.getByRole('menuitem', { name: 'Continue (as a new turn)' })).toBeVisible()
  })

  test('continued content survives page refresh', async ({ page }) => {
    const { continueApiPayloads, updatePayloads } = await setupContinueRoutes(page)
    const { chat } = await openFreshChat(page)
    const reply = await sendAndGetReply(page, 'Tell me a long story')
    await clickMessageAction(page, reply.assistantMessageId, 'Continue response')
    await expect(messageRow(page, reply.assistantMessageId).getByText(/CONTINUED_API/)).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => continueApiPayloads.length).toBeGreaterThan(0)
    await expect.poll(() => updatePayloads.length).toBeGreaterThan(0)
    await waitForGenerationToSettle(page)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await openChatById(page, chat.id)
    const row = messageRow(page, reply.assistantMessageId)
    await expect(row.getByText(/CONTINUED_API/)).toBeVisible({ timeout: 20_000 })
    await expect(row).toContainText(reply.responseText)
  })

  test('continue on non-leaf assistant message is blocked', async ({ page }) => {
    const { continueApiPayloads } = await setupContinueRoutes(page)
    await openFreshChat(page)
    const first = await sendAndGetReply(page, 'First message')
    await sendAndGetReply(page, 'Second message')

    const row = messageRow(page, first.assistantMessageId)
    await row.hover()
    await expect(row.getByRole('button', { name: 'Regenerate response' })).toBeVisible()
    await expect(row.getByRole('button', { name: 'Continue response' })).toHaveCount(0)
    await row.getByRole('button', { name: 'More actions' }).click()
    await expect(row.getByRole('menuitem', { name: /Continue/ })).toHaveCount(0)
    expect(continueApiPayloads.length).toBe(0)
    await expect(getComposer(page)).toBeEnabled()
  })
})

test('send is blocked while a message edit session is open', async ({ page }) => {
  const suffix = uniqueSuffix()
  const sends = await enableTestModeHeaders(page)
  await openFreshChat(page)
  const original = `Editable message ${suffix}`
  const turn = await sendAndGetReply(page, original)

  await clickMessageAction(page, turn.userMessageId, 'Edit message')
  const editor = messageRow(page, turn.userMessageId).getByRole('textbox', { name: 'Edit message' })
  await expect(editor).toBeVisible()
  await editor.fill(`Edited ${suffix}`)

  const before = sends.count()
  const input = getComposer(page)
  await input.fill(`Blocked send ${suffix}`)
  await input.press('Enter')
  await expect(page.getByText('Finish or cancel the current edit before sending a new message.')).toBeVisible({ timeout: 5000 })
  await page.waitForTimeout(500)
  expect(sends.count()).toBe(before)
  await expect(input).toHaveValue(`Blocked send ${suffix}`)
  await expect(getMessageList(page).getByText(`Blocked send ${suffix}`)).toHaveCount(0)

  // Cancelling the edit unblocks the send.
  await messageRow(page, turn.userMessageId).getByRole('button', { name: 'Cancel' }).click()
  await submitMessage(page, input)
  await expect(getMessageList(page).getByText(`Blocked send ${suffix}`, { exact: true })).toBeVisible()
})

test('flow view: continue button appends content to assistant message', async ({ page }) => {
  const { continueApiPayloads } = await setupContinueRoutes(page)
  await openFreshChat(page)
  const reply = await sendAndGetReply(page, 'Tell me about flow')
  await switchToFlowView(page)
  const node = page.getByTestId('flow-view').locator(`[data-testid="flow-node"][data-message-id="${reply.assistantMessageId}"]`)
  await expect(node).toBeVisible()
  await node.getByRole('button', { name: 'Continue response' }).click()
  await expect(page.getByRole('menuitem', { name: /Continue \(API\)/ })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /Continue \(prompt\)/ })).toBeVisible()
  await page.getByRole('menuitem', { name: /Continue \(API\)/ }).click()
  await expect.poll(() => continueApiPayloads.length).toBeGreaterThan(0)
  await expect(node.getByText(/CONTINUED_API/)).toBeVisible({ timeout: 15_000 })
})

test('tree view: the detail panel continues an assistant leaf', async ({ page }) => {
  const { continueApiPayloads } = await setupContinueRoutes(page)
  await openFreshChat(page)
  const reply = await sendAndGetReply(page, 'Tell me about trees')
  await switchToTreeView(page)
  await page.getByTestId('tree-view').locator(`[data-testid="tree-node"][data-message-id="${reply.assistantMessageId}"]`).click()
  const detail = page.getByTestId('tree-node-detail')
  await expect(detail.getByRole('button', { name: 'Continue' })).toBeVisible()
  // A user message has no Continue.
  await page.getByTestId('tree-view').locator(`[data-testid="tree-node"][data-message-id="${reply.userMessageId}"]`).click()
  await expect(detail.getByRole('button', { name: 'Continue' })).toHaveCount(0)
  await page.getByTestId('tree-view').locator(`[data-testid="tree-node"][data-message-id="${reply.assistantMessageId}"]`).click()
  await detail.getByRole('button', { name: 'Continue' }).click()
  await expect.poll(() => continueApiPayloads.length).toBeGreaterThan(0)
  await expect(detail.getByText(/CONTINUED_API/)).toBeVisible({ timeout: 15_000 })
})
