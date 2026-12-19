import { test, expect, Locator, Page } from './fixtures'
import {
  buildSseStream,
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getMessageList,
  openChatById,
  sendMessage,
  waitForGenerationToSettle,
} from './helpers'

/**
 * After a branch switch settles, the switched-to sibling is on screen,
 * including under mobile-grade CPU timing with recent scroll activity (the
 * late-measurement regime). Runs in the desktop and mobile projects.
 */

/**
 * `/messages/send` whose reply length is scripted per send: the scroll
 * defect is proportional to |real row height − estimated row height|, so
 * sibling heights must differ by whole screens.
 */
async function setupScriptedSendRoute(page: Page) {
  const paragraphQueue: number[] = []
  const markers: string[] = []
  let counter = 0
  await page.route('**/api/chat/messages/send', async (route) => {
    counter += 1
    const paragraphs = paragraphQueue.length > 0 ? paragraphQueue.shift()! : 6
    const marker = `Scripted response ${counter}`
    const filler = Array.from(
      { length: paragraphs },
      (_, i) => `Paragraph ${i + 1} of ${marker}. The quick brown fox jumps over the lazy dog while the storyteller keeps the scene moving with yet more descriptive prose.`,
    )
    markers.push(marker)
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [[marker, ...filler].join('\n\n')] }) })
  })
  return {
    queueParagraphs: (...counts: number[]) => { paragraphQueue.push(...counts) },
    markers,
  }
}

function rowFor(list: Locator, marker: string) {
  return list.locator('[data-message-id]').filter({ has: list.page().getByText(marker, { exact: true }) }).first()
}

async function sendAndAwaitMarker(page: Page, message: string, markers: string[]) {
  const previous = markers.length
  await sendMessage(page, message)
  await expect.poll(() => markers.length, { timeout: 20_000 }).toBeGreaterThan(previous)
  const marker = markers[previous]
  await expect(getMessageList(page).getByText(marker, { exact: true })).toBeVisible({ timeout: 20_000 })
  await waitForGenerationToSettle(page)
  return marker
}

async function rerollMessage(page: Page, targetMarker: string, markers: string[]) {
  const previous = markers.length
  const row = rowFor(getMessageList(page), targetMarker)
  await row.scrollIntoViewIfNeeded()
  await row.hover().catch(() => null)
  await row.getByRole('button', { name: 'Regenerate response' }).click()
  await expect.poll(() => markers.length, { timeout: 20_000 }).toBeGreaterThan(previous)
  await waitForGenerationToSettle(page)
  const marker = markers[previous]
  await expect(getMessageList(page).getByText(marker, { exact: true })).toBeVisible({ timeout: 20_000 })
  return marker
}

/**
 * Real scroll events right before acting: arms the virtualizer's
 * `isScrolling`, so the swapped row's attach-time measurement is skipped
 * and arrives a frame late via ResizeObserver.
 */
async function scrollJiggle(list: Locator) {
  await list.evaluate((el) => {
    el.scrollTop -= 40
    el.scrollTop += 40
  })
}

/** Slow the renderer like a mid-range phone (CDP; Chromium projects only). */
async function withCpuThrottle(page: Page, rate: number, fn: () => Promise<void>) {
  let session: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>> | null = null
  try {
    session = await page.context().newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate })
  } catch {
    session = null
  }
  try {
    await fn()
  } finally {
    if (session) {
      await session.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => null)
      await session.detach().catch(() => null)
    }
  }
}

async function switchViaChevron(page: Page, anchorMarker: string, direction: 'Previous version' | 'Next version') {
  const list = getMessageList(page)
  const row = rowFor(list, anchorMarker)
  await row.scrollIntoViewIfNeeded()
  await row.hover().catch(() => null)
  const button = row.getByRole('button', { name: direction })
  await expect(button).toBeVisible()
  await scrollJiggle(list)
  await button.click()
}

async function expectMarkerSettledInViewport(page: Page, marker: string) {
  const row = rowFor(getMessageList(page), marker)
  await expect(row, `switched-to sibling "${marker}" must be visible after the switch`).toBeInViewport({ timeout: 4000 })
  // …and stay there through the settle window (a late measurement can shift
  // scrollTop by hundreds of px after the first position looks right).
  await page.waitForTimeout(1300)
  await expect(row, `switched-to sibling "${marker}" must still be on screen after the settle window`).toBeInViewport()
}

test.describe('Branch switch keeps the viewport on the switched message', () => {
  test('switching between short and tall reroll siblings of the last message', async ({ page }) => {
    test.setTimeout(120_000)
    await enableTestModeHeaders(page)
    const scripted = await setupScriptedSendRoute(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    // Enough history that the list scrolls, then a TALL last reply.
    scripted.queueParagraphs(6, 6, 6, 6, 40)
    for (let i = 1; i <= 4; i += 1) await sendAndAwaitMarker(page, `History ${i}`, scripted.markers)
    const tallMarker = await sendAndAwaitMarker(page, 'Tall finale', scripted.markers)

    // Reroll it into a SHORT sibling (active as 2 / 2).
    scripted.queueParagraphs(1)
    const shortMarker = await rerollMessage(page, tallMarker, scripted.markers)
    await expect(rowFor(getMessageList(page), shortMarker).getByTestId('branch-navigator')).toContainText('2 / 2')

    await withCpuThrottle(page, 6, async () => {
      for (let round = 0; round < 2; round += 1) {
        await switchViaChevron(page, shortMarker, 'Previous version')
        await expectMarkerSettledInViewport(page, tallMarker)
        await switchViaChevron(page, tallMarker, 'Next version')
        await expectMarkerSettledInViewport(page, shortMarker)
      }
    })
  })

  test('switching a mid-conversation branch with different subtree lengths', async ({ page }) => {
    test.setTimeout(120_000)
    await enableTestModeHeaders(page)
    const scripted = await setupScriptedSendRoute(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)

    // A mid-tall reply with two more exchanges below it, so switching its
    // branch also swaps a multi-row subtree.
    scripted.queueParagraphs(6, 24, 6, 6)
    await sendAndAwaitMarker(page, 'Opening', scripted.markers)
    const midMarker = await sendAndAwaitMarker(page, 'Mid', scripted.markers)
    await sendAndAwaitMarker(page, 'Follow-up A', scripted.markers)
    await sendAndAwaitMarker(page, 'Follow-up B', scripted.markers)

    // Reroll the mid reply: its sibling is a leaf, so the branches render 2 rows apart.
    scripted.queueParagraphs(2)
    const midSiblingMarker = await rerollMessage(page, midMarker, scripted.markers)

    await withCpuThrottle(page, 6, async () => {
      for (let round = 0; round < 2; round += 1) {
        await switchViaChevron(page, midSiblingMarker, 'Previous version')
        await expectMarkerSettledInViewport(page, midMarker)
        await switchViaChevron(page, midMarker, 'Next version')
        await expectMarkerSettledInViewport(page, midSiblingMarker)
      }
    })
  })
})
