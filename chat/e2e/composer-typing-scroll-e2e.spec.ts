import { test, expect, Locator, Page } from './fixtures'
import {
  buildSseStream,
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getComposer,
  getMessageList,
  openChatById,
  sendMessage,
  waitForGenerationToSettle,
} from './helpers'

/**
 * Typing must not snap the chat to the reroll controls (mobile): the
 * composer growing a line shrinks the list, and that resize must not yank a
 * held reading position to the bottom, while a view the follow left at the
 * bottom keeps following.
 */

async function setupRoutes(page: Page) {
  await enableTestModeHeaders(page)
  // Long scripted replies so the transcript scrolls several screens.
  let counter = 0
  await page.route('**/api/chat/messages/send', async (route) => {
    counter += 1
    const marker = `Scripted reply ${counter}`
    const text = [marker, ...Array.from(
      { length: 8 },
      (_, i) => `Paragraph ${i + 1} of ${marker}. The storyteller keeps the scene moving with more descriptive prose about the harbour at dusk.`,
    )].join('\n\n')
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: buildSseStream({ chunks: [text] }) })
  })
}

async function distanceFromBottom(container: Locator) {
  return container.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
}

async function scrollTop(container: Locator) {
  return container.evaluate((el) => el.scrollTop)
}

/** Types a multi-line draft so the composer grows (and the list shrinks) line by line. */
async function typeGrowingDraft(page: Page) {
  const input = getComposer(page)
  const startHeight = (await input.boundingBox())!.height
  await input.click()
  for (let line = 1; line <= 4; line += 1) {
    if (line > 1) await input.press('Shift+Enter')
    await input.pressSequentially(`Draft line ${line}`, { delay: 5 })
  }
  await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(startHeight + 30)
  // Let the observer tick and any scheduled snap run.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.waitForTimeout(150)
}

async function waitForRest(container: Locator) {
  let previousTop = -1
  await expect.poll(async () => {
    const top = await scrollTop(container)
    const settled = top === previousTop
    previousTop = top
    return settled
  }, { timeout: 10_000, intervals: [300] }).toBe(true)
}

async function openLongChat(page: Page) {
  await setupRoutes(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const list = getMessageList(page)
  for (let i = 1; i <= 3; i += 1) {
    await sendMessage(page, `History ${i}`)
    await expect(list.getByText(`Scripted reply ${i}`, { exact: true })).toBeVisible({ timeout: 20_000 })
    await waitForGenerationToSettle(page)
  }
  await waitForRest(list)
  expect(await distanceFromBottom(list)).toBeLessThan(80)
  // Blur the composer the sends left focused; each test focuses it to type.
  await getComposer(page).blur()
  return { list, chatId: chat.id as string }
}

test.describe('Typing in the composer keeps the reading position', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('reading just above the bottom is not snapped to the bottom', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'positions the view with mouse wheel gestures')
    test.skip(test.info().project.name === 'mobile', 'mouse wheel gestures (the desktop project covers this at a phone viewport)')
    const { list } = await openLongChat(page)
    const box = (await list.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    // Up (escapes the follow), then back down to ~60px above the bottom:
    // inside the 80px near-bottom zone, so the follow re-arms.
    await page.mouse.wheel(0, -240)
    await page.waitForTimeout(250)
    await page.mouse.wheel(0, 180)
    await page.waitForTimeout(450)
    const distance = await distanceFromBottom(list)
    expect(distance).toBeGreaterThan(20)
    expect(distance).toBeLessThan(80)
    const before = await scrollTop(list)

    await typeGrowingDraft(page)

    expect(Math.abs((await scrollTop(list)) - before)).toBeLessThanOrEqual(2)
  })

  test('a view the follow left at the bottom keeps following the growing composer', async ({ page }) => {
    const { list } = await openLongChat(page)
    await typeGrowingDraft(page)
    expect(await distanceFromBottom(list)).toBeLessThanOrEqual(2)
  })
})
