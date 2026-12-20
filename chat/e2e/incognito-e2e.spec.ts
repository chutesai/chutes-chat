import type { Page, Request } from '@playwright/test'
import { test, expect } from './fixtures'
import {
  API_URL,
  BACKEND_STUB_RESPONSE,
  authHeaders,
  getAccessToken,
  getComposer,
  listChats,
  newSignedInPage,
  openChatById,
  submitMessage,
  uniqueSuffix,
  useRealSendEndpoint,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { attachFiles, lastMessage } from './media-helpers'

/**
 * Incognito chats against the real backend (its `/messages/send` with the test-mode model stub): the chat, its
 * attachment and its reply live in the page only. Read back through the API, the account has no chat, message or
 * file afterwards; after a reload the chat is gone; a normal chat still saves.
 */

/** Every request the page makes that could write (any method but GET). */
function recordWrites(page: Page): Request[] {
  const seen: Request[] = []
  page.on('request', (request) => {
    if (request.method() !== 'GET' && request.url().includes('/api/')) seen.push(request)
  })
  return seen
}

async function listFiles(page: Page, token: string): Promise<unknown[]> {
  const res = await page.request.get(`${API_URL}/files?limit=100`, { headers: authHeaders(token) })
  expect(res.ok(), await res.text()).toBe(true)
  const body = await res.json()
  return body.files
}

async function send(page: Page, text: string) {
  const input = getComposer(page)
  await expect(input).toBeEnabled({ timeout: 30_000 })
  await input.fill(text)
  await submitMessage(page, input)
}

test('an incognito chat stores nothing, and is gone after a reload; a normal chat still saves', async ({ browser }) => {
  const { page, close } = await newSignedInPage(browser, 'incognito')
  try {
    const token = await getAccessToken(page)
    const sends = await useRealSendEndpoint(page)
    const writes = recordWrites(page)
    expect(await listChats(page, token)).toEqual([])

    const toggle = page.getByTestId('incognito-toggle')
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('incognito-indicator')).toBeVisible()
    await expect(page.getByTestId('incognito-empty-state')).toContainText(/This chat isn.t saved/)
    await expect(page.getByTestId('incognito-note')).toBeVisible()

    const marker = `incognito-question-${uniqueSuffix()}`
    const fileText = `incognito-file-${uniqueSuffix()}`
    await attachFiles(page, [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(fileText) }])
    await send(page, marker)
    await waitForGenerationToSettle(page)
    await expect(lastMessage(page, 'user')).toContainText(marker)
    await expect(lastMessage(page, 'assistant')).toContainText(BACKEND_STUB_RESPONSE)
    await expect(page.getByTestId('incognito-indicator')).toBeVisible()

    // The send named no chat, and the attachment went to the model with it.
    expect(sends.count()).toBe(1)
    const body = sends.requests[0]
    expect(body.incognito).toBe(true)
    expect('chat_id' in body).toBe(false)
    expect(JSON.stringify(body.message_history)).toContain(fileText)

    // Nothing else was written: no chat, message, title, summary or file.
    const writePaths = writes.map((request) => new URL(request.url()).pathname)
    expect(writePaths.filter((path) => path !== '/api/chat/messages/send')).toEqual([])

    // Read back through the API: the account has no chat and no file.
    expect(await listChats(page, token)).toEqual([])
    expect(await listFiles(page, token)).toEqual([])
    await expect(page.getByRole('complementary', { name: 'Chats' })).not.toContainText(marker)

    // A reload ends it.
    await page.reload()
    await waitForChatReady(page)
    await expect(page.getByTestId('chat-main')).not.toContainText(marker)
    await expect(page.getByTestId('incognito-indicator')).toHaveCount(0)
    await expect(page.getByTestId('incognito-toggle')).toHaveAttribute('aria-pressed', 'false')
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('incognito')))).toEqual([])

    // A normal chat still saves.
    const saved = `saved-question-${uniqueSuffix()}`
    await send(page, saved)
    await waitForGenerationToSettle(page)
    await expect(lastMessage(page, 'assistant')).toContainText(BACKEND_STUB_RESPONSE)
    await expect.poll(async () => (await listChats(page, token)).length, { timeout: 15_000 }).toBe(1)
    expect(new URL(page.url()).searchParams.get('c')).toBeTruthy()
  } finally {
    await close()
  }
})

test('turning incognito off, or opening another chat, ends the incognito chat', async ({ browser }) => {
  const { page, close } = await newSignedInPage(browser, 'incognito-end')
  try {
    const token = await getAccessToken(page)
    await useRealSendEndpoint(page)

    await page.getByTestId('incognito-toggle').click()
    const first = `first-incognito-${uniqueSuffix()}`
    await send(page, first)
    await waitForGenerationToSettle(page)
    await expect(lastMessage(page, 'user')).toContainText(first)

    await page.getByTestId('incognito-toggle').click()
    await page.getByRole('button', { name: 'End chat' }).click()
    await expect(page.getByTestId('chat-main')).not.toContainText(first)
    await expect(page.getByTestId('incognito-indicator')).toHaveCount(0)

    // A stored chat in the sidebar; then an incognito chat; opening the stored one ends the incognito one.
    const stored = `stored-${uniqueSuffix()}`
    await send(page, stored)
    await waitForGenerationToSettle(page)
    await expect.poll(async () => (await listChats(page, token)).length, { timeout: 15_000 }).toBe(1)
    const [storedChat] = await listChats(page, token)
    await page.getByRole('button', { name: 'New chat' }).first().click()
    await page.getByTestId('incognito-toggle').click()
    const second = `second-incognito-${uniqueSuffix()}`
    await send(page, second)
    await waitForGenerationToSettle(page)
    await openChatById(page, storedChat.id)
    await expect(lastMessage(page, 'user')).toContainText(stored)
    await expect(page.getByTestId('chat-main')).not.toContainText(second)
    expect(await listChats(page, token)).toHaveLength(1)
  } finally {
    await close()
  }
})
