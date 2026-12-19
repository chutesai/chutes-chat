import { test, expect, Page } from './fixtures'
import {
  assertSingleRootTree,
  BACKEND_STUB_RESPONSE,
  createChat,
  flattenTree,
  getAccessToken,
  getComposer,
  getGraphSnapshot,
  getMessageList,
  getMessageTree,
  installSlowSendStream,
  messageRow,
  openChatById,
  rerollAndWait,
  sendMessage,
  sendMessageAndWaitForPersistence,
  stopButton,
  uniqueSuffix,
  useRealSendEndpoint,
  waitForGenerationToSettle,
} from './helpers'

/**
 * Stop (mid-stream or before the first token) and reroll keep one tree, and
 * every reroll stores with a parent.
 *
 * A route mock delivers the whole body at once, so the Stop tests use an
 * in-page slow stream (helpers.installSlowSendStream) instead: Stop really
 * lands mid-stream and the partial reply is checked. The send/reroll cycle uses
 * the real `/messages/send` against the backend's test-mode stub.
 */

interface StoreCapture {
  sender: string
  parent_message_id: string | null
}

async function setupStoreInterceptor(page: Page) {
  const captures: StoreCapture[] = []
  await page.route('**/api/chat/messages/store', async (route) => {
    if (route.request().method() === 'POST') {
      try {
        const body = route.request().postDataJSON()
        captures.push({ sender: body?.sender ?? 'unknown', parent_message_id: body?.parent_message_id ?? null })
      } catch { /* ignore */ }
    }
    await route.fallback()
  })
  return captures
}

async function lastAssistantId(page: Page): Promise<string> {
  const snap = await getGraphSnapshot(page)
  const id = [...snap.activePath].reverse().find((nodeId) => snap.nodes.find((n) => n.id === nodeId)?.sender === 'assistant')
  expect(id, 'an assistant reply on the active path').toBeTruthy()
  return id!
}

test.describe('Streaming failure and reroll', () => {
  test('stop generation mid-stream then reroll preserves tree', async ({ page }) => {
    await installSlowSendStream(page, { chunks: 25, intervalMs: 120 })
    await page.route('**/api/chat/models/utilization', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    const captures = await setupStoreInterceptor(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    await sendMessageAndWaitForPersistence(page, `First message ${suffix}`, { timeoutMs: 30_000 })
    await sendMessage(page, `Second message ${suffix}`)
    await expect(stopButton(page)).toBeVisible()
    // Let a few chunks arrive, then Stop.
    await expect(getMessageList(page).getByText(/SLOW_STREAM_2 part 3\./)).toBeVisible({ timeout: 10_000 })
    const partialStored = page.waitForResponse((r) => r.url().includes('/messages/store') && r.request().postDataJSON()?.sender === 'assistant')
    await stopButton(page).click()
    await partialStored
    await waitForGenerationToSettle(page)
    expect(await page.evaluate(() => (window as any).__e2eSlowSendAborts)).toBe(1)

    // The partial reply was kept and stored under the second user message.
    const partialId = await lastAssistantId(page)
    const partialText = (await messageRow(page, partialId).textContent()) ?? ''
    expect(partialText).toContain('SLOW_STREAM_2 part 1.')
    expect(partialText).not.toContain('part 25.')

    captures.length = 0
    await rerollAndWait(page, partialId, { timeoutMs: 30_000 })
    const rerolls = captures.filter((c) => c.sender === 'assistant')
    expect(rerolls.length, 'reroll must produce an assistant store').toBeGreaterThan(0)
    for (const cap of rerolls) expect(cap.parent_message_id, 'Reroll after stop must have a parent').toBeTruthy()
    await assertSingleRootTree(page, token, chat.id, 'Stop + reroll must not split tree')
  })

  test('send, reroll, send, reroll cycle with real responses preserves tree', async ({ page }) => {
    test.setTimeout(120_000)
    await useRealSendEndpoint(page)
    const captures = await setupStoreInterceptor(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const rounds = 3
    for (let i = 0; i < rounds; i++) {
      const turn = await sendMessageAndWaitForPersistence(page, `Real round ${i + 1} ${suffix}`)
      await expect(messageRow(page, turn.assistantMessageId!).getByText(BACKEND_STUB_RESPONSE, { exact: true })).toBeVisible()
      captures.length = 0
      await rerollAndWait(page, turn.assistantMessageId!)
      const rerolls = captures.filter((c) => c.sender === 'assistant')
      expect(rerolls.length, `round ${i + 1}: reroll must produce stores`).toBeGreaterThan(0)
      for (const cap of rerolls) expect(cap.parent_message_id, `round ${i + 1}: reroll parent`).toBe(turn.userMessageId)
    }
    const tree = await assertSingleRootTree(page, token, chat.id, `${rounds} send+reroll cycles must not split tree`)
    expect(flattenTree(tree.tree)).toHaveLength(rounds * 3)
  })

  test('stop generation immediately then reroll — no orphan tree', async ({ page }) => {
    await installSlowSendStream(page, { chunks: 15, intervalMs: 200 })
    await page.route('**/api/chat/models/utilization', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    const captures = await setupStoreInterceptor(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    const userStored = page.waitForResponse((r) => r.url().includes('/messages/store') && r.request().postDataJSON()?.sender === 'user')
    await sendMessage(page, `Long response please ${suffix}`)
    await userStored
    // Stop before the first chunk (the stream's first tick is 200ms out).
    await stopButton(page).click()
    await waitForGenerationToSettle(page)
    await expect(getComposer(page)).toBeEnabled()
    // Nothing arrived, so no reply was stored.
    let tree = await getMessageTree(page, token, chat.id)
    expect(flattenTree(tree.tree).map((n) => n.sender)).toEqual(['user'])

    await sendMessageAndWaitForPersistence(page, `Follow up ${suffix}`, { timeoutMs: 30_000 })
    const leaf = await lastAssistantId(page)
    captures.length = 0
    await rerollAndWait(page, leaf, { timeoutMs: 30_000 })
    const rerolls = captures.filter((c) => c.sender === 'assistant')
    expect(rerolls.length).toBeGreaterThan(0)
    for (const cap of rerolls) expect(cap.parent_message_id, 'Reroll after immediate stop must have a parent').toBeTruthy()
    tree = await assertSingleRootTree(page, token, chat.id, 'Immediate stop + follow-up + reroll must not split tree')
    // user (no reply) -> follow-up user -> reply + its reroll
    expect(flattenTree(tree.tree)).toHaveLength(4)
  })
})
