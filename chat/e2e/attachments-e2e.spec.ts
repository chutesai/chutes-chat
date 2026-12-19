import { readFileSync } from 'node:fs'
import { test, expect } from './fixtures'
import {
  BACKEND_STUB_RESPONSE,
  createChat,
  getComposer,
  openChatById,
  submitMessage,
  uniqueSuffix,
  useRealSendEndpoint,
  VISION_TOOLS_MODEL,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { attachFiles, captureStores, expectImagesDecrypted, lastMessage, minimalPdf, requireMediaRoutes, solidPng } from './media-helpers'

/**
 * Attachments, against the backend's test-mode stubs:
 * files are encrypted in the browser and uploaded as ciphertext, the user
 * message carries them inside its encrypted payload, `/send` gets OpenAI
 * content parts (text/code inlined, PDF text extracted by pdf.js, images as
 * data URLs), and after a reload everything decrypts again from the server.
 * Skips against a backend without these routes (requireMediaRoutes).
 */

test('attachments are encrypted, sent as content parts, and decrypt again after a reload', async ({ page }) => {
  const suffix = uniqueSuffix()
  const token = await requireMediaRoutes(page)
  const send = await useRealSendEndpoint(page)
  const stores = captureStores(page)
  const chat = await createChat(page, token, { model: VISION_TOOLS_MODEL })
  await openChatById(page, chat.id)

  const notes = `# Plan ${suffix}\n- buy flour\n`
  await attachFiles(page, [
    { name: `notes-${suffix}.md`, mimeType: 'text/markdown', buffer: Buffer.from(notes) },
    { name: `photo-${suffix}.png`, mimeType: 'image/png', buffer: solidPng() },
    { name: `paper-${suffix}.pdf`, mimeType: 'application/pdf', buffer: minimalPdf(`Hello PDF world ${suffix}`) },
  ])

  const input = getComposer(page)
  await input.fill(`Describe these ${suffix}`)
  const reply = waitForAssistantStore(page)
  await submitMessage(page, input)
  await reply
  await waitForGenerationToSettle(page)
  await expect(lastMessage(page, 'assistant')).toContainText(BACKEND_STUB_RESPONSE)

  // /send got the user turn as content parts: inlined file text, the PDF's
  // extracted text, and the image as a data URL (with its file id).
  const body = send.requests.at(-1)!
  const turn = body.message_history.at(-1)
  expect(Array.isArray(turn.content)).toBe(true)
  const text = turn.content.find((p: { type: string }) => p.type === 'text').text as string
  expect(text).toContain(`[Attached file: notes-${suffix}.md]`)
  expect(text).toContain(`# Plan ${suffix}`)
  expect(text).toContain(`[Attached file: paper-${suffix}.pdf]`)
  expect(text).toContain(`Hello PDF world ${suffix}`)
  expect(text).toContain(`Describe these ${suffix}`)
  const image = turn.content.find((p: { type: string }) => p.type === 'image_url')
  expect(image.image_url.url).toMatch(/^data:image\/png;base64,/)
  expect(image.file_id).toBeTruthy()

  // Nothing stored names a file or carries its plaintext.
  const userStore = stores.find((s) => s.url.endsWith('/messages/store') && s.body.includes('"sender":"user"'))!
  expect(JSON.parse(userStore.body).file_ids).toHaveLength(3)
  for (const s of stores) {
    expect(s.body).not.toContain(`notes-${suffix}`)
    expect(s.body).not.toContain(`Plan ${suffix}`)
    expect(s.body).not.toContain(`Hello PDF world ${suffix}`)
  }

  const userRow = lastMessage(page, 'user')
  await expect(userRow.getByTestId('attachment-chip')).toHaveCount(2)
  await expectImagesDecrypted(userRow, 'attachment-image', 1)

  // Reload: the message, its file names and the image decrypt from the server.
  await page.reload()
  await waitForChatReady(page)
  const reloaded = lastMessage(page, 'user')
  await expect(reloaded).toContainText(`Describe these ${suffix}`)
  await expect(reloaded.getByTestId('attachment-chip').filter({ hasText: `notes-${suffix}.md` })).toBeVisible()
  await expect(reloaded.getByTestId('attachment-chip').filter({ hasText: `paper-${suffix}.pdf` })).toBeVisible()
  await expectImagesDecrypted(reloaded, 'attachment-image', 1)

  // The decrypted download is the original file.
  const download = page.waitForEvent('download')
  await reloaded.getByTestId('attachment-chip').filter({ hasText: `notes-${suffix}.md` }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe(`notes-${suffix}.md`)
  expect(readFileSync(await file.path(), 'utf8')).toBe(notes)
})

test('images are blocked (and explained) for a model without image input', async ({ page }) => {
  const token = await requireMediaRoutes(page)
  await useRealSendEndpoint(page)
  const chat = await createChat(page, token) // the default model reads text only
  await openChatById(page, chat.id)
  await attachFiles(page, [{ name: 'cat.png', mimeType: 'image/png', buffer: solidPng() }])
  await getComposer(page).fill('What is this?')
  await expect(page.getByTestId('composer-blocked')).toContainText("can't read images")
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled()
  // Removing the image unblocks the send.
  await page.getByRole('button', { name: 'Remove cat.png' }).click()
  await expect(page.getByTestId('composer-blocked')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
})
