import { test, expect } from './fixtures'
import {
  API_URL,
  authHeaders,
  createChat,
  getAccessToken,
  sendForContextStats,
  uniqueSuffix,
  updateChatModelSettings,
} from './helpers'

/**
 * A cached summary is reused across branches that share the covered prefix,
 * dropped when the prefix diverges, and a generated summary reports the ids
 * it covers. Stats come from the stream's `start` frame.
 *
 * A cache already stored on the chat doesn't stop a browser-sent summary from
 * being reused on another branch. The stored cache covers no ids: the backend
 * refuses covered ids that aren't messages of the chat.
 */

function makeHistory(count: number, prefix: string) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message ${i} from ${prefix}`,
  }))
}

async function summarizeChat(page: Parameters<typeof getAccessToken>[0], token: string, overrides: Record<string, unknown> = {}) {
  const chat = await createChat(page, token)
  await updateChatModelSettings(page, token, chat.id, { context_trim_strategy: 'summarize', context_summarize_percent: 50, ...overrides })
  return chat
}

test.describe('branch-switch cached summary handling', () => {
  test('reuses cached summary when branches share a common prefix', async ({ page }) => {
    const token = await getAccessToken(page)
    const chat = await summarizeChat(page, token)
    const prefix = `shared-${uniqueSuffix()}`
    const sharedPrefix = makeHistory(6, prefix)
    const cachedSummary = { text: 'Summary covering shared prefix messages only.', message_ids: sharedPrefix.slice(0, 3).map((m) => m.id) }

    const statsA = await sendForContextStats(page, token, {
      chat_id: chat.id,
      message: 'Hello from branch A',
      message_history: [...sharedPrefix, { id: `${prefix}-a-6`, role: 'user', content: 'Branch A message 6' }, { id: `${prefix}-a-7`, role: 'assistant', content: 'Branch A message 7' }],
      cached_summary: cachedSummary,
    })
    expect(statsA.strategy).toBe('summarize')
    expect(statsA.summary_used).toBeTruthy()

    const statsB = await sendForContextStats(page, token, {
      chat_id: chat.id,
      message: 'Hello from branch B',
      message_history: [...sharedPrefix, { id: `${prefix}-b-6`, role: 'user', content: 'Branch B message 6' }, { id: `${prefix}-b-7`, role: 'assistant', content: 'Branch B message 7' }],
      cached_summary: cachedSummary,
    })
    expect(statsB.strategy).toBe('summarize')
    expect(statsB.summary_used).toBeTruthy()
  })

  test('a cache stored on the chat does not block reusing the summary on another branch', async ({ page }) => {
    const token = await getAccessToken(page)
    const chat = await summarizeChat(page, token)
    const sharedPrefix = makeHistory(6, `sp-${uniqueSuffix()}`)
    const cachedSummary = { text: 'Summary covering shared ancestor messages.', message_ids: sharedPrefix.slice(0, 3).map((m) => m.id) }

    const stored = await page.request.patch(`${API_URL}/chats/${chat.id}/cached-summary`, {
      headers: authHeaders(token),
      data: {
        encrypted_content: 'dGVzdC1jaXBoZXI=',
        iv: 'dGVzdC1pdi0xMjM0',
        salt: '',
        message_ids: [],
        enc_version: 3,
        invalidate_snapshot: false,
      },
    })
    expect(stored.ok(), await stored.text()).toBe(true)

    const stats = await sendForContextStats(page, token, {
      chat_id: chat.id,
      message: 'Continue on branch B',
      message_history: [...sharedPrefix, { id: 'b-6', role: 'user', content: 'Branch B divergent' }],
      cached_summary: cachedSummary,
    })
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBeTruthy()
  })

  test('invalidates summary when prefix diverges', async ({ page }) => {
    const token = await getAccessToken(page)
    const chat = await summarizeChat(page, token)
    const stats = await sendForContextStats(page, token, {
      chat_id: chat.id,
      message: 'Hello',
      message_history: [
        { id: 'b-0', role: 'user', content: 'Completely different start' },
        { id: 'b-1', role: 'assistant', content: 'Different response' },
      ],
      cached_summary: { text: 'Summary for branch A path.', message_ids: ['a-0', 'a-1', 'a-2'] },
    })
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBeFalsy()
  })

  test('summary generated_summary includes message_ids for new branch', async ({ page }) => {
    const token = await getAccessToken(page)
    // Six tiny messages never outgrow the budget: force the cadence.
    const chat = await summarizeChat(page, token, { context_summarize_every_n_messages: 1 })
    const history = makeHistory(6, `ids-${uniqueSuffix()}`)
    const stats = await sendForContextStats(page, token, { chat_id: chat.id, message: 'Hello', message_history: history })
    expect(stats.generated_summary, 'summarisation must fire on the every-1 cadence').toBeTruthy()
    expect(Array.isArray(stats.generated_summary.message_ids)).toBe(true)
    expect(stats.generated_summary.message_ids.length).toBeGreaterThan(0)
    for (const id of stats.generated_summary.message_ids) expect(history.some((m) => m.id === id)).toBe(true)
  })
})
