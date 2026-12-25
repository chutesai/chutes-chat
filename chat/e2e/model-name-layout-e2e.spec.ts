import { test, expect } from './fixtures'
import {
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  openChatById,
  sendMessage,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import type { Page } from '@playwright/test'

/**
 * Long model names, as the real catalogue has them (the fixture's Mock/… ids are too short to show this), with a chat
 * open: the selected-model button stays one line at its fixed height inside the header, from a phone to a desktop and
 * with the sidebar open; the picker's numbers sit under their headings and nothing scrolls sideways.
 */

const LONG = 'dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE'
const LONG_MODELS = [
  { id: LONG, context_length: 1_048_576, supports_reasoning: true, supported_features: ['reasoning'], confidential_compute: true, pricing: { prompt: 0.55, completion: 1.4 } },
  { id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8-TEE', context_length: 262_144, pricing: { prompt: 0.22, completion: 0.95 } },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE', context_length: 1_048_576, supports_reasoning: true, pricing: { prompt: 0.165, completion: 0.55 } },
]

// Widest first: a phone-width load closes the sidebar, and the app remembers that.
const SIZES = [
  { width: 1440, height: 900, sidebar: true },
  { width: 1024, height: 768, sidebar: true },
  { width: 768, height: 1024, sidebar: true },
  { width: 390, height: 844, sidebar: false },
  { width: 360, height: 780, sidebar: false },
  { width: 320, height: 640, sidebar: false },
] as const

async function withLongModels(page: Page) {
  await page.route('**/api/chat/models', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, models: [...body.models, ...LONG_MODELS] } })
  })
}

/** Right edges of the picker's headings and of the first row's numbers, and whether anything overflows sideways. */
async function pickerLayout(page: Page) {
  return page.getByRole('listbox').evaluate((listbox) => {
    const popover = listbox.parentElement!
    const right = (el: Element | null | undefined) => (el ? Math.round(el.getBoundingClientRect().right) : null)
    const shown = (el: Element | null | undefined) => !!el && getComputedStyle(el).display !== 'none'
    const [input, output, context, load] = Array.from(listbox.previousElementSibling!.lastElementChild!.children)
    const row = listbox.querySelector('[role=option]')!
    const price = row.querySelector('[data-testid=model-price]')!
    const [rowInput, rowOutput] = Array.from(price.children).filter((el) => !el.classList.contains('sr-only'))
    const rowContext = price.nextElementSibling
    const rowLoad = rowContext?.nextElementSibling
    const sideways = [popover, listbox, ...Array.from(listbox.querySelectorAll('[role=option]'))]
      .filter((el) => el.scrollWidth > el.clientWidth + 1).length
    return {
      headings: [right(input), right(output), shown(context) ? right(context) : null, right(load)],
      values: [right(rowInput), right(rowOutput), shown(rowContext) ? right(rowContext) : null, right(rowLoad)],
      popoverRight: right(popover),
      viewport: window.innerWidth,
      sideways,
    }
  })
}

test('a long model name keeps the selected-model button and the header at their height, with a chat open', async ({ page }) => {
  test.setTimeout(120_000)
  await withLongModels(page)
  await enableTestModeHeaders(page)
  const chat = await createChat(page, await getAccessToken(page), { model: LONG })
  await openChatById(page, chat.id)
  await sendMessage(page, 'Plan a three-day trip to Lisbon')
  await waitForGenerationToSettle(page)

  for (const size of SIZES) {
    await test.step(`${size.width} px${size.sidebar ? ', sidebar open' : ''}`, async () => {
      await page.setViewportSize({ width: size.width, height: size.height })
      await page.goto(`/?c=${chat.id}`)
      await waitForChatReady(page)
      const sidebar = page.getByRole('complementary', { name: 'Chats' })
      if (size.sidebar && !(await sidebar.isVisible())) await page.getByRole('button', { name: 'Toggle sidebar' }).click()
      if (size.sidebar) await expect(sidebar).toBeVisible()

      const trigger = page.getByRole('button', { name: /^Model: / })
      await expect(trigger.getByTitle(LONG)).toBeAttached()
      const header = page.getByTestId('chat-main').locator('header').first()
      const headerBox = (await header.boundingBox())!
      const triggerBox = (await trigger.boundingBox())!
      expect(headerBox.height).toBeLessThanOrEqual(56.5)
      expect(triggerBox.height).toBeLessThanOrEqual(36.5)
      expect(triggerBox.y).toBeGreaterThanOrEqual(headerBox.y)
      expect(triggerBox.y + triggerBox.height).toBeLessThanOrEqual(headerBox.y + headerBox.height)
      // The selected model says TEE or Non-TEE at every width, inside the button.
      const label = trigger.getByTestId('tee-label')
      await expect(label).toHaveText(/^TEE/)
      const labelBox = (await label.boundingBox())!
      expect(labelBox.y).toBeGreaterThanOrEqual(triggerBox.y)
      expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(triggerBox.y + triggerBox.height)
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(triggerBox.x + triggerBox.width)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

      await trigger.click()
      await expect(page.getByRole('listbox')).toBeVisible()
      const layout = await pickerLayout(page)
      expect(layout.sideways, JSON.stringify(layout)).toBe(0)
      expect(layout.popoverRight!, JSON.stringify(layout)).toBeLessThanOrEqual(layout.viewport)
      for (let i = 0; i < layout.headings.length; i += 1) {
        expect(Math.abs((layout.headings[i] ?? 0) - (layout.values[i] ?? 0)), JSON.stringify(layout)).toBeLessThanOrEqual(1)
      }
      await page.keyboard.press('Escape')
    })
  }
})
