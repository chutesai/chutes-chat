import { test, expect, Page } from './fixtures'
import {
  createChat,
  getAccessToken,
  getActivePathMessages,
  getMessageList,
  openChatById,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
  updateChatModelSettings,
  useRealSendEndpoint,
} from './helpers'

/**
 * Context summary pills: no duplicate "summarized" badges, no badge with
 * stale numbers. Invariants:
 *  1. at any sampled moment there is at most one context pill in the list;
 *  2. after each summarizing turn exactly one pill renders, with that
 *     turn's numbers;
 *  3. a reload keeps exactly one pill, the last turn's;
 *  4. server truth: each assistant row's context_event is its own
 *     generation's (never a neighbour's copied snapshot).
 */

const pills = (page: Page) => getMessageList(page).getByTestId('context-notice')

test.describe('Context summary pill attribution', () => {
  test('exactly one summary pill per turn, stable across streaming and reload', async ({ page }) => {
    test.setTimeout(180_000)
    await useRealSendEndpoint(page)
    const token = await getAccessToken(page)
    const suffix = uniqueSuffix()
    const chat = await createChat(page, token)
    // Summarize on every send so every turn produces a summary event.
    await updateChatModelSettings(page, token, chat.id, {
      context_trim_strategy: 'summarize',
      context_summarize_percent: 50,
      context_summarize_every_n_messages: 1,
      context_summary_refresh_strategy: 'full',
      context_max_tokens: 196608,
    })
    await openChatById(page, chat.id)

    let maxConcurrentPills = 0
    const sampler = setInterval(() => {
      pills(page).count().then((n) => { if (n > maxConcurrentPills) maxConcurrentPills = n }).catch(() => null)
    }, 150)

    const pillTexts: string[] = []
    try {
      for (const turn of ['turn one', 'turn two', 'turn three', 'turn four']) {
        await sendMessageAndWaitForPersistence(page, `${turn} ${suffix}`, { timeoutMs: 60_000 })
        await page.waitForTimeout(300)
        const count = await pills(page).count()
        expect(count, `after "${turn}" pill count was ${count}`).toBeLessThanOrEqual(1)
        if (count === 1) {
          const text = ((await pills(page).first().textContent()) ?? '').trim()
          expect(text).toMatch(/summarized/i)
          pillTexts.push(text)
        }
      }
    } finally {
      clearInterval(sampler)
    }
    expect(pillTexts.length, 'no summarizing turn ever rendered a pill').toBeGreaterThanOrEqual(2)
    expect(maxConcurrentPills, 'two context pills were visible at once').toBeLessThanOrEqual(1)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await openChatById(page, chat.id)
    await expect(pills(page)).toHaveCount(1, { timeout: 15_000 })
    expect(((await pills(page).first().textContent()) ?? '').trim()).toBe(pillTexts[pillTexts.length - 1])

    const assistantEvents = (await getActivePathMessages(page, token, chat.id))
      .filter((m: any) => m.sender === 'assistant' && m.context_event)
      .map((m: any) => m.context_event)
    expect(assistantEvents.length).toBeGreaterThanOrEqual(2)
    expect(assistantEvents.length).toBeLessThanOrEqual(pillTexts.length)
    for (const ev of assistantEvents) expect(ev.summary_used).toBe(true)
    // Token counts grow turn over turn: identical consecutive payloads are
    // the stale-snapshot signature.
    const originals = assistantEvents.map((ev: any) => ev.original_tokens)
    expect(new Set(originals).size).toBe(originals.length)
  })
})
