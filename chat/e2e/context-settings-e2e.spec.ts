import { test, expect, Page } from './fixtures'
import {
  ALT_MODEL_2,
  createChat,
  getAccessToken,
  getChatData,
  getComposer,
  getMessageList,
  openChatById,
  sendMessageAndWaitForPersistence,
  switchView,
  uniqueSuffix,
  updateChatModelSettings,
  useRealSendEndpoint,
} from './helpers'
import { expectChatSetting } from './chat-test-utils'

/**
 * Context settings for a plain chat against the real `/messages/send` in
 * test mode (one token per word, stub summarizer). The context details are
 * one modal, opened from a reply's context notice or the header's token
 * stats, with a Composition/Diff toggle.
 */

const buildWords = (count: number) => Array.from({ length: count }, (_, idx) => `word${idx}`).join(' ')
const LONG = buildWords(350)

async function sendUserTurn(page: Page, message: string) {
  await sendMessageAndWaitForPersistence(page, message, { timeoutMs: 60_000 })
}

async function getLastContextStats(page: Page, token: string, chatId: string) {
  let resolved: any = null
  await expect.poll(async () => {
    resolved = (await getChatData(page, token, chatId)).last_context_stats
    return Boolean(resolved)
  }, { timeout: 10_000 }).toBe(true)
  return resolved
}

async function expectLastContextStat(page: Page, token: string, chatId: string, key: string, expected: unknown, timeout = 10_000) {
  await expect.poll(async () => (await getChatData(page, token, chatId)).last_context_stats?.[key], { timeout }).toBe(expected)
}

const modal = (page: Page) => page.getByTestId('context-details-modal')
const notices = (page: Page) => getMessageList(page).getByTestId('context-notice')

async function closeContextModal(page: Page) {
  await modal(page).getByRole('button', { name: 'Close context details' }).click()
  await expect(modal(page)).toBeHidden()
}

async function openContextDiffFromNotice(page: Page, label: RegExp) {
  const notice = notices(page).filter({ hasText: label }).first()
  await expect(notice).toBeVisible()
  await notice.click()
  await modal(page).getByTestId('context-mode-diff').click()
  await expect(modal(page).getByRole('heading', { name: 'Context diff' })).toBeVisible()
}

async function openCompositionFromTokens(page: Page) {
  await page.getByTestId('context-stats-button').click()
  await modal(page).getByTestId('context-mode-composition').click()
  await expect(modal(page).getByRole('heading', { name: 'Context', exact: true })).toBeVisible()
}

async function getContextDiffCounts(page: Page) {
  const before = modal(page).getByTestId('context-diff-before')
  return {
    total: await before.locator('[data-testid="context-entry"]').count(),
    trimmed: await before.locator('[data-context-status="trimmed"]').count(),
    summarized: await before.locator('[data-context-status="summarized"]').count(),
    kept: await before.locator('[data-context-status="kept"]').count(),
  }
}

async function getCompositionCount(page: Page) {
  const text = await modal(page).getByTestId('context-composition-count').innerText()
  const match = text.match(/\((\d+)\)/)
  expect(match).toBeTruthy()
  return Number(match![1])
}

/** A chat with the given settings, opened (settings set before opening, so the page shows them). */
async function openChatWithSettings(page: Page, settings: Record<string, unknown>) {
  await useRealSendEndpoint(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await updateChatModelSettings(page, token, chat.id, settings)
  await openChatById(page, chat.id)
  return { token, chatId: chat.id as string }
}

test('chat context settings apply and strategies work', async ({ page }) => {
  test.setTimeout(150_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_strategy', 'remove_oldest')
  await expectChatSetting(page, token, chatId, 'context_trim_target_percent', 50)
  await expectChatSetting(page, token, chatId, 'context_max_tokens', 520)

  for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} ${i}`)
  await expectLastContextStat(page, token, chatId, 'trimmed', true)
  await expectLastContextStat(page, token, chatId, 'trim_target_percent', 50)

  await openContextDiffFromNotice(page, /trimmed/i)
  const counts = await getContextDiffCounts(page)
  expect(counts.trimmed).toBeGreaterThan(0)
  expect(counts.trimmed).toBeLessThan(counts.total)
  await closeContextModal(page)

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Trim oldest: 50%')).toBeVisible()
  await closeContextModal(page)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'remove_oldest', context_trim_message_count: 1, context_trim_target_percent: null, context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_message_count', 1)
  await sendUserTurn(page, `${LONG} message-count`)
  await expectLastContextStat(page, token, chatId, 'trimmed', true)
  await expectLastContextStat(page, token, chatId, 'trim_message_count', 1)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_strategy', 'summarize')
  await sendUserTurn(page, `${LONG} summarize-percent`)
  await expectLastContextStat(page, token, chatId, 'summary_used', true)

  await openContextDiffFromNotice(page, /summarized/i)
  await expect(modal(page).getByTestId('context-diff-after').locator('[data-context-status="summary"]')).toBeVisible()
  await expect(modal(page).locator('[data-context-status="trimmed"]')).toHaveCount(0)
  await closeContextModal(page)

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Summary in context')).toBeVisible()
  await expect(modal(page).getByText('Summarize: 50%')).toBeVisible()
  await modal(page).getByRole('button', { name: 'Delete cached summary' }).click()
  await expect(modal(page).getByText('Summary in context')).toBeHidden()
  await closeContextModal(page)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_message_count: 2, context_summarize_every_n_messages: 2, context_summary_refresh_strategy: 'full', context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_summarize_message_count', 2)
  await expectChatSetting(page, token, chatId, 'context_summarize_every_n_messages', 2)
  await expectChatSetting(page, token, chatId, 'context_summary_refresh_strategy', 'full')
  await sendUserTurn(page, 'short message one')
  await sendUserTurn(page, 'short message two')
  await expectLastContextStat(page, token, chatId, 'summary_used', true)
  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Summary in context')).toBeVisible()
  await closeContextModal(page)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'none', context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_strategy', 'none')
  await sendUserTurn(page, 'no trim message')
  await expectLastContextStat(page, token, chatId, 'strategy', 'none')
  await expectLastContextStat(page, token, chatId, 'trimmed', false)
  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Strategy: none')).toBeVisible()
})

test.describe('context diff/composition modals', () => {
  const cases: Array<{ name: string; settings: Record<string, unknown>; kind: 'trim' | 'summarize' | 'none' }> = [
    { name: 'trim percent', kind: 'trim', settings: { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50 } },
    { name: 'trim count', kind: 'trim', settings: { context_trim_strategy: 'remove_oldest', context_trim_message_count: 2 } },
    { name: 'summarize percent', kind: 'summarize', settings: { context_trim_strategy: 'summarize', context_summary_refresh_strategy: 'incremental', context_summarize_every_n_messages: 0, context_summarize_percent: 50 } },
    { name: 'summarize count', kind: 'summarize', settings: { context_trim_strategy: 'summarize', context_summary_refresh_strategy: 'incremental', context_summarize_every_n_messages: 0, context_summarize_message_count: 2 } },
    { name: 'none', kind: 'none', settings: { context_trim_strategy: 'none' } },
  ]

  for (const testCase of cases) {
    test(`chat context diff + composition (${testCase.name})`, async ({ page }) => {
      test.setTimeout(120_000)
      const { token, chatId } = await openChatWithSettings(page, { context_max_tokens: 520, ...testCase.settings })
      for (const [key, value] of Object.entries(testCase.settings)) await expectChatSetting(page, token, chatId, key, value)

      for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} ${i}`)

      if (testCase.kind === 'trim') {
        const stats = await getLastContextStats(page, token, chatId)
        expect(stats.trimmed).toBe(true)
        await openContextDiffFromNotice(page, /trimmed/i)
        const counts = await getContextDiffCounts(page)
        const expectedKept = stats.context_message_ids?.length ?? 0
        // ±1: the reply generated after the snapshot counts as kept in the
        // modal but isn't in the snapshot's context_message_ids.
        expect(Math.abs(counts.trimmed - Math.max(0, counts.total - expectedKept))).toBeLessThanOrEqual(1)
        expect(counts.trimmed).toBeGreaterThan(0)
        expect(counts.summarized).toBe(0)
        await closeContextModal(page)

        await openCompositionFromTokens(page)
        expect([expectedKept, expectedKept + 1]).toContain(await getCompositionCount(page))
        await closeContextModal(page)
      }

      if (testCase.kind === 'summarize') {
        await expectLastContextStat(page, token, chatId, 'summary_used', true, 20_000)
        const stats = await getLastContextStats(page, token, chatId)
        await openContextDiffFromNotice(page, /summarized/i)
        const counts = await getContextDiffCounts(page)
        const expectedKept = stats.context_message_ids?.length ?? 0
        expect(Math.abs(counts.summarized - Math.max(0, counts.total - expectedKept))).toBeLessThanOrEqual(1)
        expect(counts.trimmed).toBe(0)
        await expect(modal(page).getByTestId('context-diff-after').locator('[data-context-status="summary"]')).toBeVisible()
        await closeContextModal(page)

        await openCompositionFromTokens(page)
        await expect(modal(page).getByText('Summary in context')).toBeVisible()
        expect([expectedKept, expectedKept + 1]).toContain(await getCompositionCount(page))
        await closeContextModal(page)
      }

      if (testCase.kind === 'none') {
        await expectLastContextStat(page, token, chatId, 'strategy', 'none')
        await expect(notices(page)).toHaveCount(0)
        await openCompositionFromTokens(page)
        await expect(modal(page).getByText('Strategy: none')).toBeVisible()
        await closeContextModal(page)
      }
    })
  }
})

test('context trimming notice shows different before and after token counts', async ({ page }) => {
  test.setTimeout(120_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 520 })
  for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} ${i}`)
  expect((await getLastContextStats(page, token, chatId)).trimmed).toBe(true)

  const notice = notices(page).filter({ hasText: /trimmed/i }).first()
  await expect(notice).toBeVisible()
  const match = ((await notice.textContent()) || '').match(/(\d+)\s*tokens?\s*->\s*(\d+)\s*tokens?/i)
  expect(match).toBeTruthy()
  expect(Number(match![2])).toBeLessThan(Number(match![1]))
})

test('context displays verify token counter, diff panels, and composition detail', async ({ page }) => {
  test.setTimeout(150_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 520 })

  await sendUserTurn(page, `${LONG} baseline`)
  const badge = page.getByTestId('context-stats-button')
  await expect(badge).toBeVisible()
  const baseline = parseInt(((await badge.textContent()) || '').match(/(\d[\d.,]*)/)?.[1]?.replace(/,/g, '') || '0', 10)
  expect(baseline).toBeGreaterThan(0)

  for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} round${i}`)
  await expectLastContextStat(page, token, chatId, 'trimmed', true)

  const trimNotice = notices(page).filter({ hasText: /trimmed/i }).first()
  await expect(trimNotice).toBeVisible()
  const delta = ((await trimNotice.textContent()) || '').match(/(\d+)\s*tokens?\s*->\s*(\d+)\s*tokens?/i)
  expect(delta).toBeTruthy()
  expect(Number(delta![2])).toBeLessThan(Number(delta![1]))

  await openContextDiffFromNotice(page, /trimmed/i)
  const beforePanel = modal(page).getByTestId('context-diff-before')
  const afterPanel = modal(page).getByTestId('context-diff-after')
  const beforeCount = await beforePanel.locator('[data-testid="context-entry"]').count()
  const afterCount = await afterPanel.locator('[data-testid="context-entry"]').count()
  expect(beforeCount).toBeGreaterThan(0)
  expect(afterCount).toBeGreaterThan(0)
  expect(afterCount).toBeLessThanOrEqual(beforeCount)
  expect(await afterPanel.locator('[data-context-status="trimmed"]').count()).toBe(0)
  expect(await beforePanel.locator('[data-context-status="trimmed"]').count()).toBeGreaterThan(0)
  await closeContextModal(page)

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Trim oldest: 50%')).toBeVisible()
  const kept = await getCompositionCount(page)
  expect(kept).toBeGreaterThan(0)
  expect(kept).toBeLessThan(beforeCount)
  await closeContextModal(page)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  await sendUserTurn(page, `${LONG} summarize-trigger`)
  await expectLastContextStat(page, token, chatId, 'summary_used', true)
  const summaryNotice = notices(page).filter({ hasText: /summarized/i }).first()
  await expect(summaryNotice).toBeVisible()
  const summaryDelta = ((await summaryNotice.textContent()) || '').match(/(\d+)\s*tokens?\s*->\s*(\d+)\s*tokens?/i)
  if (summaryDelta) expect(Number(summaryDelta[2])).toBeLessThanOrEqual(Number(summaryDelta[1]))

  await openContextDiffFromNotice(page, /summarized/i)
  const afterSummary = modal(page).getByTestId('context-diff-after').locator('[data-context-status="summary"]')
  await expect(afterSummary).toBeVisible()
  expect(((await afterSummary.textContent()) ?? '').length).toBeGreaterThan(0)
  expect(await modal(page).getByTestId('context-diff-after').locator('[data-context-status="summarized"]').count()).toBe(0)
  await closeContextModal(page)

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Summary in context')).toBeVisible()
  await expect(modal(page).getByText('Summarize: 50%')).toBeVisible()
  await closeContextModal(page)

  const noticesBeforeNone = await notices(page).count()
  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'none', context_max_tokens: 520 })
  await sendUserTurn(page, 'no trim final')
  await expectLastContextStat(page, token, chatId, 'strategy', 'none')
  await expectLastContextStat(page, token, chatId, 'trimmed', false)
  await expectLastContextStat(page, token, chatId, 'summary_in_context', false)

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Strategy: none')).toBeVisible()
  await expect(modal(page).getByText('Summary in context')).toHaveCount(0)
  await expect(modal(page).getByText(/^\d[\d,]* tokens$/)).toBeVisible()
  await closeContextModal(page)
  // Switching to 'none' adds no new notice.
  expect(await notices(page).count()).toBeLessThanOrEqual(noticesBeforeNone)
})

test('live context trimming: after section is non-empty and trim percent is reasonable', async ({ page }) => {
  test.setTimeout(150_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 520 })
  for (let i = 0; i < 4; i += 1) await sendUserTurn(page, `${LONG} live-trim-${i}`)

  await expectLastContextStat(page, token, chatId, 'trimmed', true, 20_000)
  const stats = await getLastContextStats(page, token, chatId)
  expect(stats.trim_target_percent).toBe(50)
  expect(stats.final_tokens).toBeGreaterThan(0)
  expect(stats.final_tokens).toBeLessThan(stats.original_tokens)
  expect((stats.context_message_ids || []).length, 'After section should have kept messages').toBeGreaterThan(0)

  await openContextDiffFromNotice(page, /trimmed/i)
  const afterCount = await modal(page).getByTestId('context-diff-after').locator('[data-testid="context-entry"]').count()
  const beforeCount = await modal(page).getByTestId('context-diff-before').locator('[data-testid="context-entry"]').count()
  expect(afterCount, 'After panel should not be empty').toBeGreaterThan(0)
  expect(afterCount, 'After should have fewer entries than before').toBeLessThan(beforeCount)
  await closeContextModal(page)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  await sendUserTurn(page, `${LONG} live-summarize-trigger`)
  await expectLastContextStat(page, token, chatId, 'summary_used', true, 20_000)
  const sumStats = await getLastContextStats(page, token, chatId)
  expect(sumStats.final_tokens).toBeGreaterThan(0)

  await openContextDiffFromNotice(page, /summarized/i)
  const sumAfter = modal(page).getByTestId('context-diff-after')
  expect(await sumAfter.locator('[data-testid="context-entry"]').count(), 'Summarize after panel should not be empty').toBeGreaterThan(0)
  await expect(sumAfter.locator('[data-context-status="summary"]'), 'After panel should contain the summary').toBeVisible()
  await closeContextModal(page)

  const sumKeptIds: string[] = sumStats.context_message_ids || []
  if (sumKeptIds.length > 0) {
    await openCompositionFromTokens(page)
    expect([sumKeptIds.length, sumKeptIds.length + 1]).toContain(await getCompositionCount(page))
  }
})

test('mode switches clear stale values and unavailable summary models can be replaced', async ({ page }) => {
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 35, context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_target_percent', 35)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'remove_oldest', context_trim_message_count: 7, context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_trim_target_percent', null)
  await expectChatSetting(page, token, chatId, 'context_trim_message_count', 7)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_message_count: 6, context_summarize_every_n_messages: 2, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_summarize_message_count', 6)

  await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  await expectChatSetting(page, token, chatId, 'context_summarize_message_count', null)

  // A summary model can be replaced (and cleared back to the default).
  await updateChatModelSettings(page, token, chatId, { context_summary_model: 'Gone/Unavailable-Model' })
  await expectChatSetting(page, token, chatId, 'context_summary_model', 'Gone/Unavailable-Model')
  await updateChatModelSettings(page, token, chatId, { context_summary_model: ALT_MODEL_2 })
  await expectChatSetting(page, token, chatId, 'context_summary_model', ALT_MODEL_2)
  await updateChatModelSettings(page, token, chatId, { context_summary_model: null })
  await expectChatSetting(page, token, chatId, 'context_summary_model', null)
})

test('summarization persists across subsequent messages, refresh, and all view modes', async ({ page }) => {
  test.setTimeout(240_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} persist-${i}`)

  await expectLastContextStat(page, token, chatId, 'summary_used', true, 20_000)
  const first = await getLastContextStats(page, token, chatId)
  expect(first.final_tokens).toBeLessThan(first.original_tokens)

  const expectSummaryNoticeVisible = async () => {
    const notice = notices(page).filter({ hasText: /summarized/i }).first()
    await expect(notice).toBeVisible()
    const delta = ((await notice.textContent()) || '').match(/(\d+)\s*tokens?\s*->\s*(\d+)\s*tokens?/i)
    expect(delta).toBeTruthy()
    expect(Number(delta![2])).toBeLessThan(Number(delta![1]))
  }
  const expectApiStatsSummarized = async () => {
    const stats = await getLastContextStats(page, token, chatId)
    expect(stats.summary_used).toBe(true)
    expect(stats.summary_in_context).toBe(true)
    expect(stats.final_tokens).toBeLessThan(stats.original_tokens)
  }
  const expectTokenBadgeVisible = () => expect(page.getByTestId('context-stats-button')).toBeVisible()

  // Across messages in the list view.
  await expectSummaryNoticeVisible()
  await sendUserTurn(page, `${LONG} default-followup`)
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()

  // Across a reload.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openChatById(page, chatId)
  await expectTokenBadgeVisible()
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()
  await sendUserTurn(page, `${LONG} after-refresh`)
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()

  // Across the flow and tree views.
  await switchView(page, 'flow')
  await expectTokenBadgeVisible()
  await switchView(page, 'list')
  await sendUserTurn(page, `${LONG} post-flow`)
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()

  await switchView(page, 'tree')
  await expectTokenBadgeVisible()
  await switchView(page, 'list')
  await sendUserTurn(page, `${LONG} post-tree`)
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openChatById(page, chatId)
  await expectTokenBadgeVisible()
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()
  await switchView(page, 'flow')
  await expectTokenBadgeVisible()
  await switchView(page, 'tree')
  await expectTokenBadgeVisible()
  await switchView(page, 'list')
  await sendUserTurn(page, `${LONG} final-check`)
  await expectApiStatsSummarized()
  await expectSummaryNoticeVisible()
})

// Editing the cached summary clears last_context_stats.generated_summary, so a
// reload shows the edited text, not the pre-edit summary.
test('editing the cached summary survives a chat reload', async ({ page }) => {
  test.setTimeout(180_000)
  const { token, chatId } = await openChatWithSettings(page, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_max_tokens: 520 })
  for (let i = 0; i < 3; i += 1) await sendUserTurn(page, `${LONG} edit-${i}`)

  await expectLastContextStat(page, token, chatId, 'summary_used', true, 20_000)
  const statsBefore = await getLastContextStats(page, token, chatId)
  expect(statsBefore.generated_summary?.message_ids?.length).toBeGreaterThan(0)
  expect(statsBefore.generated_summary?.text).toBeUndefined()
  await expect.poll(async () => Boolean((await getChatData(page, token, chatId)).cached_summary_encrypted)).toBe(true)
  const preEditCiphertext: string = (await getChatData(page, token, chatId)).cached_summary_encrypted

  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Summary in context')).toBeVisible()
  const SECRET = `secret-edit-${uniqueSuffix()}`
  await modal(page).getByTestId('summary-edit-button').click()
  const textarea = modal(page).getByTestId('summary-edit-textarea')
  await expect(textarea).toBeVisible()
  const preEditSnapshot = await textarea.inputValue()
  expect(preEditSnapshot.length).toBeGreaterThan(0)
  await textarea.fill(SECRET)
  await expect(modal(page).getByTestId('summary-save-button')).toBeEnabled()
  await modal(page).getByTestId('summary-save-button').click()
  await expect(modal(page).getByTestId('summary-edit-button')).toBeVisible({ timeout: 15_000 })
  await expect(modal(page).locator('[data-context-status="summary"]').first()).toContainText(SECRET)

  // The stale snapshot is dropped server-side; summary_used stays.
  await expect.poll(async () => (await getChatData(page, token, chatId)).last_context_stats?.generated_summary, { timeout: 10_000 }).toBeNull()
  const statsAfter = await getLastContextStats(page, token, chatId)
  expect(statsAfter.summary_used).toBe(true)
  expect(statsAfter.summary_in_context).toBe(true)
  expect(statsAfter.summary_model).toBeNull()
  const chatRecord = await getChatData(page, token, chatId)
  expect(chatRecord.cached_summary_encrypted).toBeTruthy()
  expect(chatRecord.cached_summary_encrypted).not.toBe(preEditCiphertext)
  expect(chatRecord.cached_summary_encrypted).not.toContain(SECRET)
  await closeContextModal(page)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openChatById(page, chatId)
  await expect(getComposer(page)).toBeEnabled()
  await openCompositionFromTokens(page)
  await expect(modal(page).getByText('Summary in context')).toBeVisible()
  const block = modal(page).locator('[data-context-status="summary"]').first()
  await expect(block).toContainText(SECRET)
  await expect(block).not.toContainText(preEditSnapshot)
})
