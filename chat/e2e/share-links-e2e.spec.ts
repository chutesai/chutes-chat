import { test, expect, type Browser, type Page } from './fixtures'
import {
  BACKEND_STUB_RESPONSE,
  BASE_URL,
  E2E_PIN,
  createChat,
  getComposer,
  getMessageList,
  newSignedInPage,
  openChatById,
  submitMessage,
  uniqueSuffix,
  useRealSendEndpoint,
  VISION_TOOLS_MODEL,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { attachFiles, expectImagesDecrypted, lastMessage, requireMediaRoutes, solidPng } from './media-helpers'

/**
 * Encrypted share links end to end: the owner shares a branch with an
 * attachment and a generated image; a browser with no account opens the
 * link and decrypts everything locally; revoking makes the link
 * unavailable; "Continue in your account" copies the chat into another
 * account (signed in already, or through sign-in + PIN setup) and the copy
 * decrypts after a reload. The create request carries no typed plaintext
 * and no key.
 */

/** An empty browser: no session, no keys. */
async function anonymousPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  return { page: await context.newPage(), close: () => context.close() }
}

/** A chat whose active branch has a user message with an image attachment and a reply. */
async function chatWithAttachment(page: Page, suffix: string) {
  const token = await requireMediaRoutes(page)
  await useRealSendEndpoint(page)
  const chat = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  await openChatById(page, chat.id)
  await attachFiles(page, [{ name: `photo-${suffix}.png`, mimeType: 'image/png', buffer: solidPng(16, 12, [30, 120, 200]) }])
  const input = getComposer(page)
  await input.fill(`Share me ${suffix}`)
  const reply = waitForAssistantStore(page)
  await submitMessage(page, input)
  await reply
  await waitForGenerationToSettle(page)
  await expect(lastMessage(page, 'assistant')).toContainText(BACKEND_STUB_RESPONSE)
  return chat
}

/** Share the open chat from the chat menu; returns the link and the POST /shares body. */
async function shareFromChatMenu(page: Page, options: { scope?: 'branch' | 'tree' } = {}) {
  await page.getByRole('button', { name: 'Chat actions' }).click()
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  const dialog = page.getByTestId('share-dialog')
  await expect(dialog).toBeVisible()
  if (options.scope === 'tree') await dialog.getByLabel('Whole chat, every branch').check()
  const created = page.waitForRequest((r) => r.method() === 'POST' && /\/api\/chat\/shares$/.test(r.url()))
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const request = await created
  const field = dialog.getByLabel('Share link')
  await expect(field).toHaveValue(/\/s\/[A-Za-z0-9_-]+#k=[A-Za-z0-9_-]{43}$/, { timeout: 30_000 })
  const link = await field.inputValue()
  return { dialog, link, body: request.postData() ?? '' }
}

test('a shared branch opens decrypted in a browser with no account, until it is revoked', async ({ page, browser }) => {
  test.setTimeout(150_000)
  const suffix = uniqueSuffix()
  await chatWithAttachment(page, suffix)

  // A generated image on the same branch (image mode).
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Image' }).click()
  await expect(page.getByRole('combobox', { name: 'Image model' })).toBeEnabled({ timeout: 20_000 })
  const input = getComposer(page)
  await input.fill(`a lighthouse ${suffix}`)
  const imageReply = waitForAssistantStore(page)
  await submitMessage(page, input)
  await imageReply
  await waitForGenerationToSettle(page)
  await expectImagesDecrypted(lastMessage(page, 'assistant'), 'generated-image', 1)

  const { dialog, link, body } = await shareFromChatMenu(page)
  const key = new URL(link).hash.slice('#k='.length)
  // The create request: ciphertext, ids, scope, expiry. No typed text, no file name, no key.
  for (const secret of [`Share me ${suffix}`, `lighthouse ${suffix}`, `photo-${suffix}`, BACKEND_STUB_RESPONSE, key]) {
    expect(body).not.toContain(secret)
  }
  const parsed = JSON.parse(body)
  expect(parsed).toMatchObject({ scope: 'path', enc_version: 1, expires_at: null })
  // The attachment, its thumbnail, and the generated image (and its thumbnail).
  expect(parsed.file_ids.length).toBeGreaterThanOrEqual(3)

  // Someone with the link, signed out.
  const viewer = await anonymousPage(browser)
  try {
    const sentRequests: string[] = []
    viewer.page.on('request', (r) => sentRequests.push(r.url()))
    await viewer.page.goto(link)
    await expect(viewer.page.getByTestId('shared-conversation')).toBeVisible({ timeout: 60_000 })
    // The key left the address bar, and no request ever carried it.
    expect(viewer.page.url()).not.toContain('#')
    expect(sentRequests.join('\n')).not.toContain(key)
    await expect(viewer.page).toHaveTitle('Shared chat · Chutes Chat')
    await expect(viewer.page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/)
    await expect(viewer.page.locator('meta[property="og:title"]')).toHaveAttribute('content', 'Shared chat · Chutes Chat')
    // The generic preview: the one image, and no address of its own (the link names the share; the page never does).
    await expect(viewer.page.locator('meta[property="og:image"]')).toHaveAttribute('content', /^https:\/\/[^/]+\/og\/chutes-chat\.png\?v=[0-9a-f]{12}$/)
    await expect(viewer.page.locator('meta[property="og:url"]')).toHaveCount(0)
    await expect(viewer.page.locator('link[rel="canonical"]')).toHaveCount(0)

    const conversation = viewer.page.getByTestId('shared-conversation')
    await expect(conversation).toContainText(`Share me ${suffix}`)
    await expect(conversation).toContainText(BACKEND_STUB_RESPONSE)
    await expect(conversation).toContainText(`a lighthouse ${suffix}`)
    await expectImagesDecrypted(conversation, 'attachment-image', 1)
    await expectImagesDecrypted(conversation, 'generated-image', 1)

    // The owner revokes it from the dialog's list.
    const row = dialog.getByTestId('shared-link')
    await expect(row).toHaveCount(1)
    await row.getByRole('button', { name: 'Revoke this link' }).click()
    await page.getByRole('button', { name: 'Revoke', exact: true }).click()
    await expect(dialog.getByTestId('shared-links-empty')).toBeVisible()

    await viewer.page.goto(link)
    await expect(viewer.page.getByTestId('share-state')).toHaveAttribute('data-state', 'unavailable', { timeout: 30_000 })
    await expect(viewer.page.getByText('This shared chat isn’t available')).toBeVisible()
  } finally {
    await viewer.close()
  }
})

test('continue in your account copies the chat into a second signed-in user', async ({ page, browser }) => {
  test.setTimeout(150_000)
  const suffix = uniqueSuffix()
  await chatWithAttachment(page, suffix)
  const { link } = await shareFromChatMenu(page, { scope: 'tree' })

  const second = await newSignedInPage(browser, 'share-copy')
  try {
    await second.page.goto(link)
    await expect(second.page.getByTestId('shared-conversation')).toContainText(`Share me ${suffix}`, { timeout: 60_000 })
    await second.page.getByRole('button', { name: 'Continue in your account' }).click()
    await second.page.waitForURL(/\/\?c=/, { timeout: 60_000 })
    await waitForChatReady(second.page)
    const list = getMessageList(second.page)
    await expect(list).toContainText(`Share me ${suffix}`)
    await expect(list).toContainText(BACKEND_STUB_RESPONSE)
    await expectImagesDecrypted(lastMessage(second.page, 'user'), 'attachment-image', 1)

    // The copy is the second user's own: it decrypts after a reload, from their files.
    await second.page.reload()
    await waitForChatReady(second.page)
    await expect(getMessageList(second.page)).toContainText(`Share me ${suffix}`, { timeout: 30_000 })
    await expectImagesDecrypted(lastMessage(second.page, 'user'), 'attachment-image', 1)
  } finally {
    await second.close()
  }
})

test('continue in your account keeps the link through sign-in and PIN setup', async ({ page, browser }) => {
  test.setTimeout(150_000)
  const suffix = uniqueSuffix()
  await chatWithAttachment(page, suffix)
  const { link } = await shareFromChatMenu(page)
  const key = new URL(link).hash.slice('#k='.length)

  const viewer = await anonymousPage(browser)
  try {
    const sentRequests: string[] = []
    viewer.page.on('request', (r) => sentRequests.push(`${r.url()} ${r.postData() ?? ''}`))
    await viewer.page.goto(link)
    await expect(viewer.page.getByTestId('shared-conversation')).toContainText(`Share me ${suffix}`, { timeout: 60_000 })
    await viewer.page.getByRole('button', { name: 'Continue in your account' }).click()

    await viewer.page.waitForURL(/\/signin/, { timeout: 30_000 })
    const form = viewer.page.getByRole('form', { name: 'Test-mode sign-in' })
    await form.getByLabel('Fake Chutes username').fill(`share-signin-${suffix}`.slice(0, 60))
    await form.getByRole('button', { name: 'Test-mode sign-in' }).click()
    await viewer.page.waitForURL(/\/setup-pin/, { timeout: 30_000 })
    await viewer.page.getByLabel(/^PIN/).fill(E2E_PIN)
    await viewer.page.getByLabel('Confirm PIN').fill(E2E_PIN)
    await viewer.page.getByRole('button', { name: 'Set PIN' }).click()

    // Back to the share, then into the new chat.
    await viewer.page.waitForURL(/\/\?c=/, { timeout: 60_000 })
    await waitForChatReady(viewer.page)
    await expect(getMessageList(viewer.page)).toContainText(`Share me ${suffix}`)
    await expectImagesDecrypted(lastMessage(viewer.page, 'user'), 'attachment-image', 1)
    // The key never went over the wire, sign-in included.
    expect(sentRequests.join('\n')).not.toContain(key)
    expect(await viewer.page.evaluate(() => sessionStorage.getItem('chutes_chat_pending_share'))).toBeNull()

    await viewer.page.reload()
    await waitForChatReady(viewer.page)
    await expect(getMessageList(viewer.page)).toContainText(`Share me ${suffix}`, { timeout: 30_000 })
  } finally {
    await viewer.close()
  }
})
