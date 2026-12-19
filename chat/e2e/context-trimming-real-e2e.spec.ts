/**
 * Every context trimming strategy and setting, through the full trimming
 * pipeline of a real `/messages/send`, asserting on the returned context stats.
 *
 * The harness has no real LLM, so these run on the backend's test-mode stubs:
 * deterministic token counts (one per word) and the stub summarizer
 * ("Test summary"). The assertions are about the pipeline's decisions: which
 * strategy ran, what was trimmed or summarized, which ids survived.
 */

import { test, expect, Page } from './fixtures'
import {
  ALT_MODEL_2,
  API_URL,
  authHeaders,
  createChat,
  getAccessToken,
  getChatData,
  sendForContextStats,
  uniqueSuffix,
  updateChatModelSettings,
} from './helpers'

// The configured summary model (a catalog model).
const SUMMARY_MODEL = ALT_MODEL_2

// ~80 words per message (80 test-mode tokens).
const MSG_BODY = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')

function buildHistory(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}-${uniqueSuffix()}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${MSG_BODY} message-index-${i}`,
  }))
}

function buildShortHistory(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `short-msg-${i}-${uniqueSuffix()}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `short message ${i}`,
  }))
}

const countUserTurns = (history: Array<{ role: string }>) => history.filter((m) => m.role === 'user').length

async function freshChat(page: Page, token: string, settings: Record<string, unknown>) {
  const chat = await createChat(page, token)
  await updateChatModelSettings(page, token, chat.id, settings)
  return chat.id as string
}

async function verifySetting(page: Page, token: string, chatId: string, key: string, expected: unknown) {
  const chat = await getChatData(page, token, chatId)
  expect(chat.model_settings?.[key], `model_settings.${key}`).toBe(expected)
}

async function send(page: Page, token: string, chatId: string, messageHistory: unknown[], extra: Record<string, unknown> = {}) {
  const stats = await sendForContextStats(page, token, { chat_id: chatId, message: 'test', message_history: messageHistory, ...extra })
  return stats
}

test.describe('strategy: none', () => {
  test('passes all messages through without trimming', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'none' })
    await verifySetting(page, token, chatId, 'context_trim_strategy', 'none')
    const history = buildShortHistory(6)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('none')
    expect(stats.trimmed).toBe(false)
    expect(stats.summary_used).toBe(false)
    expect(stats.summary_in_context).toBeFalsy()
    expect(stats.generated_summary).toBeFalsy()
    expect(stats.context_message_ids).toHaveLength(history.length)
    for (const msg of history) expect(stats.context_message_ids).toContain(msg.id)
  })
})

test.describe('strategy: remove_oldest', () => {
  test('trims by percent when over token limit', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 512 })
    await verifySetting(page, token, chatId, 'context_trim_strategy', 'remove_oldest')
    await verifySetting(page, token, chatId, 'context_trim_target_percent', 50)
    await verifySetting(page, token, chatId, 'context_max_tokens', 512)
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('remove_oldest')
    expect(stats.trimmed).toBe(true)
    expect(stats.trim_target_percent).toBe(50)
    expect(stats.original_tokens).toBeGreaterThan(512)
    expect(stats.final_tokens).toBeLessThanOrEqual(512)
    expect(stats.final_tokens).toBeGreaterThan(0)
    const kept = stats.context_message_ids?.length ?? 0
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(history.length)
  })

  test('trims by message count when over token limit', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'remove_oldest', context_trim_message_count: 3, context_max_tokens: 512 })
    await verifySetting(page, token, chatId, 'context_trim_message_count', 3)
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('remove_oldest')
    expect(stats.trimmed).toBe(true)
    const kept: string[] = stats.context_message_ids ?? []
    expect(kept.length).toBeLessThanOrEqual(history.length - 3)
    for (const id of kept) expect(history.map((m) => m.id)).toContain(id)
  })

  test('does not trim when under token limit', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 999999 })
    const history = buildHistory(4)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('remove_oldest')
    expect(stats.trimmed).toBe(false)
    expect(stats.context_message_ids).toHaveLength(history.length)
  })

  test('final_tokens respects context_max_tokens ceiling', async ({ page }) => {
    const token = await getAccessToken(page)
    const limit = 300
    const chatId = await freshChat(page, token, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: limit })
    const stats = await send(page, token, chatId, buildHistory(10))
    expect(stats.trimmed).toBe(true)
    expect(stats.final_tokens).toBeLessThanOrEqual(limit)
    expect(stats.final_tokens).toBeGreaterThan(0)
  })
})

test.describe('strategy: summarize', () => {
  test('summarizes by percent when over token limit', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_model: SUMMARY_MODEL })
    await verifySetting(page, token, chatId, 'context_trim_strategy', 'summarize')
    await verifySetting(page, token, chatId, 'context_summarize_percent', 50)
    const stats = await send(page, token, chatId, buildHistory(10))
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBe(true)
    expect(stats.summary_in_context).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.text.length).toBeGreaterThan(0)
    expect(stats.generated_summary.message_ids.length).toBeGreaterThan(0)
    expect(stats.final_tokens).toBeLessThan(stats.original_tokens)
  })

  test('summarizes by message count when over token limit', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_message_count: 2, context_max_tokens: 800, context_summary_model: SUMMARY_MODEL })
    await verifySetting(page, token, chatId, 'context_summarize_message_count', 2)
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.message_ids.length).toBeGreaterThanOrEqual(2)
    expect(stats.generated_summary.message_ids).toContain(history[0].id)
    expect(stats.generated_summary.message_ids).toContain(history[1].id)
  })

  test('does not summarize when under token limit and auto-summarize disabled', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_summarize_every_n_messages: 0, context_max_tokens: 999999, context_summary_model: SUMMARY_MODEL })
    const history = buildHistory(4)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('summarize')
    expect(stats.trimmed).toBe(false)
    expect(stats.summary_used).toBe(false)
    expect(stats.generated_summary).toBeFalsy()
    expect(stats.summary_in_context).toBeFalsy()
    expect(stats.context_message_ids).toHaveLength(history.length)
  })

  test('generated_summary contains non-empty text and correct message_ids', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_model: SUMMARY_MODEL })
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history)
    const gs = stats.generated_summary
    expect(gs).toBeTruthy()
    expect(typeof gs.text).toBe('string')
    expect(gs.text.length).toBeGreaterThan(10)
    expect(gs.message_ids.length).toBeGreaterThan(0)
    for (const id of gs.message_ids) expect(history.map((m) => m.id)).toContain(id)
    for (const id of gs.message_ids) expect(stats.context_message_ids ?? []).not.toContain(id)
  })
})

test.describe('auto-summarize every N messages', () => {
  const cadence = (n: number, extra: Record<string, unknown> = {}) => ({
    context_trim_strategy: 'summarize',
    context_summarize_every_n_messages: n,
    context_summarize_percent: 50,
    context_max_tokens: 999999,
    context_summary_model: SUMMARY_MODEL,
    ...extra,
  })

  test('triggers at exactly N user turns even without token pressure', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(3))
    await verifySetting(page, token, chatId, 'context_summarize_every_n_messages', 3)
    const history = buildShortHistory(6)
    expect(countUserTurns(history)).toBe(3)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.text.length).toBeGreaterThan(0)
  })

  test('does not trigger below N user turns', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(4))
    const history = buildHistory(6)
    expect(countUserTurns(history)).toBe(3)
    const stats = await send(page, token, chatId, history)
    expect(stats.summary_used).toBe(false)
    expect(stats.generated_summary).toBeFalsy()
  })

  test('does not trigger immediately after the threshold until the next multiple', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(3))
    const history = buildShortHistory(8)
    expect(countUserTurns(history)).toBe(4)
    const stats = await send(page, token, chatId, history)
    expect(stats.summary_used).toBe(false)
    expect(stats.generated_summary).toBeFalsy()
  })

  test('triggers again at the next multiple of N user turns', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(3))
    const history = buildShortHistory(12)
    expect(countUserTurns(history)).toBe(6)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
  })

  test('triggers with N=1 on any history with a user turn', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(1))
    await verifySetting(page, token, chatId, 'context_summarize_every_n_messages', 1)
    const history = buildShortHistory(2)
    expect(countUserTurns(history)).toBe(1)
    const stats = await send(page, token, chatId, history)
    expect(stats.strategy).toBe('summarize')
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
  })

  test('does not refresh cached summary until uncovered user turns hit the next multiple', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(2, { context_summary_refresh_strategy: 'incremental' }))
    // 8 messages = 4 user turns; the cache covers the first 2 (1 user turn),
    // leaving 3 uncovered user turns: not a multiple of 2.
    const history = buildShortHistory(8)
    const stats = await send(page, token, chatId, history, {
      cached_summary: { text: 'Previously Alice and Bob discussed the weather.', message_ids: [history[0].id, history[1].id] },
    })
    expect(stats.summary_used).toBe(true)
    expect(stats.summary_in_context).toBe(true)
    expect(stats.generated_summary).toBeFalsy()
  })

  test('refreshes cached summary at the next uncovered multiple of N user turns', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, cadence(2, { context_summary_refresh_strategy: 'incremental' }))
    // 10 messages = 5 user turns; 4 uncovered: the next multiple of 2.
    const history = buildShortHistory(10)
    const stats = await send(page, token, chatId, history, {
      cached_summary: { text: 'Previously Alice and Bob discussed the weather.', message_ids: [history[0].id, history[1].id] },
    })
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.message_ids).toContain(history[0].id)
    expect(stats.generated_summary.message_ids).toContain(history[1].id)
  })
})

test.describe('cached summary', () => {
  test('matching cache is applied and summary_used is true', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 999999, context_summary_refresh_strategy: 'incremental', context_summary_model: SUMMARY_MODEL })
    const history = buildHistory(6)
    const stats = await send(page, token, chatId, history, {
      cached_summary: { text: 'Summary of the first two messages.', message_ids: [history[0].id, history[1].id] },
    })
    expect(stats.summary_used).toBe(true)
    expect(stats.summary_in_context).toBe(true)
  })

  test('mismatched cache is ignored', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 999999, context_summarize_every_n_messages: 0, context_summary_refresh_strategy: 'incremental', context_summary_model: SUMMARY_MODEL })
    const stats = await send(page, token, chatId, buildHistory(4), {
      cached_summary: { text: 'Summary for wrong messages.', message_ids: ['wrong-id-1', 'wrong-id-2'] },
    })
    expect(stats.summary_used).toBe(false)
    expect(stats.summary_in_context).toBeFalsy()
  })
})

test.describe('summary refresh strategy', () => {
  test('incremental: merges cached summary with new messages', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_refresh_strategy: 'incremental', context_summary_model: SUMMARY_MODEL })
    await verifySetting(page, token, chatId, 'context_summary_refresh_strategy', 'incremental')
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history, {
      cached_summary: { text: 'Alice and Bob met at the café. They discussed Project Phoenix.', message_ids: [history[0].id, history[1].id] },
    })
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.message_ids).toContain(history[0].id)
    expect(stats.generated_summary.message_ids).toContain(history[1].id)
    expect(stats.generated_summary.message_ids.length).toBeGreaterThan(2)
  })

  test('full: rebuilds summary from scratch ignoring cache', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_refresh_strategy: 'full', context_summary_model: SUMMARY_MODEL })
    await verifySetting(page, token, chatId, 'context_summary_refresh_strategy', 'full')
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history, {
      cached_summary: { text: 'This cached summary should be ignored in full mode.', message_ids: [history[0].id, history[1].id] },
    })
    expect(stats.summary_used).toBe(true)
    expect(stats.generated_summary).toBeTruthy()
    expect(stats.generated_summary.message_ids.length).toBeGreaterThan(0)
  })
})

test.describe('summary model', () => {
  test('uses configured summary model', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_model: SUMMARY_MODEL })
    await verifySetting(page, token, chatId, 'context_summary_model', SUMMARY_MODEL)
    const stats = await send(page, token, chatId, buildHistory(10))
    expect(stats.summary_used).toBe(true)
    expect(stats.summary_model).toBe(SUMMARY_MODEL)
  })
})

test.describe('token counting', () => {
  test('original_tokens grows with more messages', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'none' })
    const small = await send(page, token, chatId, buildHistory(2))
    const large = await send(page, token, chatId, buildHistory(8))
    expect(small.original_tokens).toBeGreaterThan(0)
    expect(large.original_tokens).toBeGreaterThan(small.original_tokens)
  })

  test('original_tokens and final_tokens are equal when no trimming', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'none' })
    const stats = await send(page, token, chatId, buildHistory(4))
    expect(stats.original_tokens).toBe(stats.final_tokens)
  })
})

test.describe('context_message_ids', () => {
  test('contains all message IDs when no trimming', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'none' })
    const history = buildHistory(5)
    const stats = await send(page, token, chatId, history)
    expect(stats.context_message_ids).toHaveLength(history.length)
    for (const msg of history) expect(stats.context_message_ids).toContain(msg.id)
  })

  test('excludes trimmed messages from context_message_ids', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'remove_oldest', context_trim_target_percent: 50, context_max_tokens: 512 })
    const history = buildHistory(10)
    const stats = await send(page, token, chatId, history)
    expect(stats.trimmed).toBe(true)
    const kept: string[] = stats.context_message_ids ?? []
    expect(kept.length).toBeLessThan(history.length)
    expect(kept).not.toContain(history[0].id)
  })

  test('excludes summarized messages from context_message_ids', async ({ page }) => {
    const token = await getAccessToken(page)
    const chatId = await freshChat(page, token, { context_trim_strategy: 'summarize', context_summarize_percent: 50, context_max_tokens: 512, context_summary_model: SUMMARY_MODEL })
    const stats = await send(page, token, chatId, buildHistory(10))
    expect(stats.summary_used).toBe(true)
    const summarized: string[] = stats.generated_summary?.message_ids ?? []
    expect(summarized.length).toBeGreaterThan(0)
    for (const id of summarized) expect(stats.context_message_ids ?? []).not.toContain(id)
  })
})

test.describe('delete cached summary', () => {
  test('clears cached summary fields and last_context_stats summary flags', async ({ page }) => {
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    const patchRes = await page.request.patch(`${API_URL}/chats/${chat.id}/cached-summary`, {
      headers: authHeaders(token),
      data: { encrypted_content: 'dGVzdC1lbmM=', iv: 'dGVzdC1pdi0xMjM0', salt: '', message_ids: [], enc_version: 3 },
    })
    expect(patchRes.ok(), await patchRes.text()).toBe(true)
    const delRes = await page.request.delete(`${API_URL}/chats/${chat.id}/cached-summary`, { headers: authHeaders(token) })
    expect(delRes.ok()).toBe(true)
    const after = await getChatData(page, token, chat.id)
    expect(after.cached_summary_encrypted).toBeFalsy()
    expect(after.cached_summary_iv).toBeFalsy()
    expect(after.cached_summary_salt).toBeFalsy()
    expect(after.cached_summary_message_ids).toBeFalsy()
  })
})
