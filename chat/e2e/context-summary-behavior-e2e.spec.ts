import { test, expect, Page } from './fixtures'
import {
  createChat,
  deleteMessageViaUI,
  getAccessToken,
  getChatData,
  getComposer,
  openChatById,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
  updateChatModelSettings,
  useRealSendEndpoint,
} from './helpers'

/**
 * The summary system end to end against the real backend (test-mode stub LLM):
 *  1. every-N cadence counts user turns; coverage only grows;
 *  2. full refresh regenerates on every summarizing turn;
 *  3. the browser caches the summary encrypted on the chat after each
 *     generation (plaintext never persists in last_context_stats);
 *  4. "Delete cached summary" wipes it and the next cadence hit rebuilds it;
 *  5. deleting a covered message invalidates the cache.
 * The delete button acts at once (no confirmation, no alert).
 */

async function seedSummarizeChat(page: Page, token: string, settings: Record<string, unknown>) {
  const chat = await createChat(page, token)
  await updateChatModelSettings(page, token, chat.id, {
    context_trim_strategy: 'summarize',
    context_summarize_percent: 50,
    context_max_tokens: 196608, // never requires a fit: cadence-only triggers
    ...settings,
  })
  return chat
}

async function sendAndSettle(page: Page, message: string) {
  return sendMessageAndWaitForPersistence(page, message, { timeoutMs: 60_000 })
}

test.describe('Summary system behavior', () => {
  test('every-N cadence with incremental refresh: trigger, reuse, re-trigger', async ({ page }) => {
    await useRealSendEndpoint(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await seedSummarizeChat(page, token, { context_summarize_every_n_messages: 2, context_summary_refresh_strategy: 'incremental' })
    await openChatById(page, chat.id)

    // Turn 1: below the every-2 cadence.
    await sendAndSettle(page, `turn one ${suffix}`)
    let stats = (await getChatData(page, token, chat.id)).last_context_stats
    expect(stats.summary_used, 'turn 1 must not summarize').toBeFalsy()
    expect(stats.generated_summary).toBeFalsy()

    // Turn 2: cadence hit: a summary is generated (ids persist, text never
    // does) and the browser stores it encrypted on the chat.
    await sendAndSettle(page, `turn two ${suffix}`)
    stats = (await getChatData(page, token, chat.id)).last_context_stats
    expect(stats.summary_used, 'turn 2 must summarize').toBe(true)
    expect(stats.generated_summary?.message_ids?.length).toBeGreaterThan(0)
    expect(stats.generated_summary?.text, 'plaintext must not persist at rest').toBeUndefined()
    expect(stats.summary_model, 'the summary model is reported').toBeTruthy()
    await expect.poll(async () => Boolean((await getChatData(page, token, chat.id)).cached_summary_encrypted), {
      timeout: 10_000, message: 'the browser must save the encrypted summary',
    }).toBe(true)
    const coverageAfter2: string[] = stats.generated_summary.message_ids

    // Turn 3: the summary stays in play and coverage only grows.
    await sendAndSettle(page, `turn three ${suffix}`)
    const after3 = await getChatData(page, token, chat.id)
    expect(after3.last_context_stats.summary_used, 'turn 3 keeps a summary in play').toBe(true)
    const coverageAfter3: string[] = after3.cached_summary_message_ids || []
    for (const id of coverageAfter2) expect(coverageAfter3, 'coverage never loses covered messages').toContain(id)
    expect(coverageAfter3.length).toBeGreaterThanOrEqual(coverageAfter2.length)
  })

  test('full refresh regenerates on every summarizing turn', async ({ page }) => {
    await useRealSendEndpoint(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await seedSummarizeChat(page, token, { context_summarize_every_n_messages: 1, context_summary_refresh_strategy: 'full' })
    await openChatById(page, chat.id)

    // The first send has no earlier user turn in its history: no cadence fires.
    await sendAndSettle(page, `full refresh warmup ${suffix}`)
    let stats = (await getChatData(page, token, chat.id)).last_context_stats
    expect(stats.summary_used, 'first send never summarizes').toBeFalsy()

    const idCounts: number[] = []
    for (const turn of ['one', 'two', 'three']) {
      await sendAndSettle(page, `full refresh ${turn} ${suffix}`)
      stats = (await getChatData(page, token, chat.id)).last_context_stats
      expect(stats.summary_used, `turn ${turn} summarizes`).toBe(true)
      expect(stats.generated_summary?.message_ids?.length, `turn ${turn} regenerates`).toBeGreaterThan(0)
      idCounts.push(stats.generated_summary.message_ids.length)
    }
    expect(idCounts[2]).toBeGreaterThan(idCounts[0])
  })

  test('Delete cached summary wipes the stored summary and the next turn rebuilds it', async ({ page }) => {
    await useRealSendEndpoint(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await seedSummarizeChat(page, token, { context_summarize_every_n_messages: 1, context_summary_refresh_strategy: 'incremental' })
    await openChatById(page, chat.id)

    await sendAndSettle(page, `delete flow one ${suffix}`)
    await sendAndSettle(page, `delete flow two ${suffix}`)
    await expect.poll(async () => Boolean((await getChatData(page, token, chat.id)).cached_summary_encrypted)).toBe(true)

    // The context modal from the header's token stats.
    await page.getByTestId('context-stats-button').click()
    const modal = page.getByTestId('context-details-modal')
    await expect(modal.getByText('Summary in context')).toBeVisible()
    await modal.getByRole('button', { name: 'Delete cached summary' }).click()
    await expect.poll(async () => Boolean((await getChatData(page, token, chat.id)).cached_summary_encrypted), {
      timeout: 10_000, message: 'delete must clear the server-side ciphertext',
    }).toBe(false)
    await expect(modal.getByText('Summary in context')).toBeHidden()
    await modal.getByRole('button', { name: 'Close context details' }).click()
    await expect(modal).toBeHidden()

    // The next cadence hit rebuilds it.
    await sendAndSettle(page, `delete flow three ${suffix}`)
    const stats = (await getChatData(page, token, chat.id)).last_context_stats
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary?.message_ids?.length).toBeGreaterThan(0)
    await expect.poll(async () => Boolean((await getChatData(page, token, chat.id)).cached_summary_encrypted)).toBe(true)
  })

  test('deleting a summary-covered message invalidates the cache and forces regeneration', async ({ page }) => {
    await useRealSendEndpoint(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await seedSummarizeChat(page, token, { context_summarize_every_n_messages: 1, context_summary_refresh_strategy: 'incremental' })
    await openChatById(page, chat.id)

    const first = await sendAndSettle(page, `covered one ${suffix}`)
    await sendAndSettle(page, `covered two ${suffix}`)
    await expect.poll(async () => ((await getChatData(page, token, chat.id)).cached_summary_message_ids || []).length).toBeGreaterThan(0)
    const coveredIds: string[] = (await getChatData(page, token, chat.id)).cached_summary_message_ids
    expect(coveredIds).toContain(first.userMessageId)

    // Delete a covered message (the first user message, keeping its reply).
    await deleteMessageViaUI(page, first.userMessageId!, { cascade: false })
    await expect.poll(async () => Boolean((await getChatData(page, token, chat.id)).cached_summary_encrypted), {
      timeout: 10_000, message: 'deleting a covered message must clear the cached summary',
    }).toBe(false)

    // The next send regenerates coverage without the deleted message.
    await expect(getComposer(page)).toBeEnabled()
    await sendAndSettle(page, `covered three ${suffix}`)
    const after = await getChatData(page, token, chat.id)
    expect(after.last_context_stats.summary_used).toBe(true)
    expect(after.last_context_stats.generated_summary?.message_ids?.length).toBeGreaterThan(0)
    await expect.poll(async () => (await getChatData(page, token, chat.id)).cached_summary_message_ids || []).not.toContain(first.userMessageId)
  })
})
