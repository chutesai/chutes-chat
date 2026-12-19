import { test, expect } from './fixtures'
import { createChat, getAccessToken, sendForContextStats, uniqueSuffix, updateChatModelSettings } from './helpers'

/**
 * Context trimming. The stats come from the stream's `start` frame
 * (helpers.sendViaApi).
 */
test('cached summaries are recognized in context stats', async ({ page }) => {
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await updateChatModelSettings(page, token, chat.id, {
    context_trim_strategy: 'summarize',
    context_trim_target_percent: 50,
    context_summarize_percent: 50,
  })

  const messageHistory = [
    { id: `m1-${uniqueSuffix()}`, role: 'user', content: 'Oldest message.' },
    { id: `m2-${uniqueSuffix()}`, role: 'assistant', content: 'Second message.' },
  ]
  const match = await sendForContextStats(page, token, {
    chat_id: chat.id,
    message: 'Hello',
    message_history: messageHistory,
    cached_summary: { text: 'Cached summary of the opening messages.', message_ids: [messageHistory[0].id, messageHistory[1].id] },
  })
  expect(match.strategy).toBe('summarize')
  expect(match.summary_used).toBeTruthy()

  const mismatch = await sendForContextStats(page, token, {
    chat_id: chat.id,
    message: 'Hello',
    message_history: messageHistory,
    cached_summary: { text: 'Wrong summary', message_ids: ['missing-id', messageHistory[1].id] },
  })
  expect(mismatch.summary_used).toBeFalsy()
})
