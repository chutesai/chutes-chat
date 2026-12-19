import { test, expect, Page, Request } from './fixtures'
import {
  API_URL,
  authHeaders,
  clickMessageAction,
  getAccessToken,
  getChatData,
  getComposer,
  getGraphSnapshot,
  getMessageTree,
  messageRow,
  newSignedInPage,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
  updateChatModelSettings,
  useRealSendEndpoint,
  waitForGenerationToSettle,
} from './helpers'
import { closeChatSettings, openChatSettings, settingsPanel } from './chat-test-utils'

/**
 * No plaintext on the wire to storage. Every request that
 * persists something — message stores and edits, titles, the chat system
 * prompt, custom instructions, settings, the cached summary — carries
 * ciphertext only: none of the typed text appears in its body, either
 * verbatim or base64-encoded. The only requests allowed to carry plaintext
 * are the in-flight model calls (`/messages/send`, `/messages/summarize`),
 * and the test checks they do (so the capture is known to work).
 *
 * Runs as its own fresh account: it sets custom instructions, which are
 * user-wide.
 */

interface Captured {
  method: string
  path: string
  body: string
}

const PERSISTING = [
  /^POST \/api\/chat\/messages\/store$/,
  /^PUT \/api\/chat\/messages\/[^/]+$/,
  /^PATCH \/api\/chat\/chats\/[^/]+\/title$/,
  /^PUT \/api\/chat\/chats\/[^/]+\/system-prompt$/,
  /^PUT \/api\/chat\/users\/me\/settings$/,
  /^PATCH \/api\/chat\/chats\/[^/]+\/cached-summary$/,
  /^PATCH \/api\/chat\/chats\/[^/]+\/model-settings$/,
  /^POST \/api\/chat\/chats\/$/,
]
const IN_FLIGHT = [/^POST \/api\/chat\/messages\/send$/, /^POST \/api\/chat\/messages\/summarize$/]

function capture(page: Page): Captured[] {
  const captured: Captured[] = []
  page.on('request', (request: Request) => {
    const url = new URL(request.url())
    if (!url.pathname.startsWith('/api/chat/') || request.method() === 'GET') return
    captured.push({ method: request.method(), path: url.pathname, body: request.postData() ?? '' })
  })
  return captured
}

/** Every string inside a JSON value (keys too). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      strings(v, out)
    }
  }
  return out
}

/** The text a string decodes to if it is base64 (standard or URL-safe), else ''. */
function base64Decoded(s: string): string {
  if (s.length < 8 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return ''
  try {
    return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1')
  } catch {
    return ''
  }
}

function expectNoSecrets(label: string, raw: string, secrets: string[]) {
  for (const secret of secrets) expect(raw, `${label}: plaintext "${secret}" on the wire`).not.toContain(secret)
  let parsed: unknown = null
  try { parsed = JSON.parse(raw) } catch { /* not JSON */ }
  for (const value of strings(parsed)) {
    const decoded = base64Decoded(value)
    for (const secret of secrets) expect(decoded, `${label}: "${secret}" base64-encoded on the wire`).not.toContain(secret)
  }
}

test('no plaintext on the wire to storage', async ({ browser }) => {
  test.setTimeout(150_000)
  const suffix = uniqueSuffix().replace(/[^a-z0-9]/gi, '')
  const SECRETS = {
    instructions: `ciSecret${suffix}`,
    message: `msgSecret${suffix}`,
    systemPrompt: `spSecret${suffix}`,
    title: `titleSecret${suffix}`,
    edit: `editSecret${suffix}`,
    summary: `summarySecret${suffix}`,
  }
  const all = Object.values(SECRETS)

  const { page, close } = await newSignedInPage(browser, 'e2e-wire')
  try {
    await useRealSendEndpoint(page)
    const captured = capture(page)
    const token = await getAccessToken(page)

    // Custom instructions (user-wide).
    await openChatSettings(page, 'Instructions')
    await settingsPanel(page).locator('#settings-custom-instructions').fill(`Always mention ${SECRETS.instructions}.`)
    await settingsPanel(page).getByRole('button', { name: 'Save' }).first().click()
    await expect(settingsPanel(page).getByRole('status').filter({ hasText: 'Saved' })).toBeVisible()
    await closeChatSettings(page)

    // First message: creates the chat and titles it from the message.
    const first = await sendMessageAndWaitForPersistence(page, `Hello ${SECRETS.message} one`, { timeoutMs: 60_000 })
    const chatId = (await getGraphSnapshot(page)).chatId!
    await expect.poll(async () => Boolean((await getChatData(page, token, chatId)).title_encrypted)).toBe(true)

    // The chat's own system prompt.
    await openChatSettings(page, 'Instructions')
    await settingsPanel(page).locator('#settings-chat-system-prompt').fill(`Use the codename ${SECRETS.systemPrompt}.`)
    await settingsPanel(page).getByRole('button', { name: 'Save' }).nth(1).click()
    await expect(settingsPanel(page).getByRole('status').filter({ hasText: 'Saved' })).toBeVisible()
    await closeChatSettings(page)

    // Summarize on every send, so the next turn produces a summary the
    // browser encrypts and stores.
    await updateChatModelSettings(page, token, chatId, { context_trim_strategy: 'summarize', context_summarize_every_n_messages: 1, context_max_tokens: 196608 })
    const second = await sendMessageAndWaitForPersistence(page, `More ${SECRETS.message} two`, { timeoutMs: 60_000 })
    await expect.poll(async () => Boolean((await getChatData(page, token, chatId)).cached_summary_encrypted)).toBe(true)

    // Rename.
    await page.locator('header button[title="Rename chat"]').click()
    const rename = page.getByTestId('app-dialog')
    await rename.getByRole('textbox').fill(`Renamed ${SECRETS.title}`)
    const titled = page.waitForResponse((r) => r.url().includes(`/chats/${chatId}/title`) && r.request().method() === 'PATCH')
    await rename.getByRole('button', { name: 'Save' }).click()
    expect((await titled).ok()).toBe(true)

    // Edit the last reply in place.
    await clickMessageAction(page, second.assistantMessageId!, 'Edit message')
    await messageRow(page, second.assistantMessageId!).getByRole('textbox', { name: 'Edit message' }).fill(`Edited ${SECRETS.edit}`)
    const edited = page.waitForResponse((r) => r.url().includes(`/messages/${second.assistantMessageId}`) && r.request().method() === 'PUT')
    await messageRow(page, second.assistantMessageId!).getByRole('button', { name: 'Save', exact: true }).click()
    expect((await edited).ok()).toBe(true)

    // Edit the cached summary.
    await page.getByTestId('context-stats-button').click()
    const modal = page.getByTestId('context-details-modal')
    await modal.getByTestId('context-mode-composition').click()
    await modal.getByTestId('summary-edit-button').click()
    await modal.getByTestId('summary-edit-textarea').fill(`Summary ${SECRETS.summary}`)
    const summarySaved = page.waitForResponse((r) => r.url().includes(`/chats/${chatId}/cached-summary`) && r.request().method() === 'PATCH')
    await modal.getByTestId('summary-save-button').click()
    expect((await summarySaved).ok()).toBe(true)
    await modal.getByRole('button', { name: 'Close context details' }).click()

    // Continue the edited reply (the update is ciphertext too).
    const continued = page.waitForResponse((r) => r.url().includes(`/messages/${second.assistantMessageId}`) && r.request().method() === 'PUT')
    await clickMessageAction(page, second.assistantMessageId!, 'Continue response')
    expect((await continued).ok()).toBe(true)
    await waitForGenerationToSettle(page)
    await expect(getComposer(page)).toBeEnabled()

    // --- The wire -------------------------------------------------------
    const keyed = captured.map((c) => ({ ...c, key: `${c.method} ${c.path}` }))
    const persisting = keyed.filter((c) => PERSISTING.some((re) => re.test(c.key)))
    for (const request of persisting) expectNoSecrets(request.key, request.body, all)

    // Each kind of write happened, and carried v3 ciphertext (bound to its context).
    const bodies = (re: RegExp) => persisting.filter((c) => re.test(c.key)).map((c) => JSON.parse(c.body || '{}'))
    const stores = bodies(/messages\/store$/)
    expect(stores.length).toBe(4)
    for (const body of stores) {
      expect(body.encrypted_content).toBeTruthy()
      expect(body.iv).toBeTruthy()
      expect(body.enc_version).toBe(3)
      expect(body.content ?? body.message ?? body.text).toBeUndefined()
    }
    const updates = bodies(/^PUT \/api\/chat\/messages\//)
    expect(updates.length).toBeGreaterThanOrEqual(2)
    for (const body of updates) {
      expect(body.encrypted_content).toBeTruthy()
      expect(body.enc_version).toBe(3)
    }
    const titles = bodies(/\/title$/)
    expect(titles.length).toBeGreaterThanOrEqual(2) // auto-title + rename
    for (const body of titles) {
      expect(body.title_encrypted).toBeTruthy()
      expect(body.title_enc_version).toBe(3)
    }
    const prompts = bodies(/\/system-prompt$/)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].system_prompt_encrypted).toBeTruthy()
    expect(prompts[0].system_prompt_enc_version).toBe(3)
    const settings = bodies(/users\/me\/settings$/).filter((b) => 'custom_instructions_encrypted' in b)
    expect(settings).toHaveLength(1)
    expect(settings[0].custom_instructions_encrypted).toBeTruthy()
    expect(settings[0].custom_instructions_enc_version).toBe(3)
    const summaries = bodies(/cached-summary$/)
    expect(summaries.length).toBeGreaterThanOrEqual(2) // auto-save + edit
    for (const body of summaries) {
      expect(body.encrypted_content).toBeTruthy()
      expect(body.enc_version).toBe(3)
    }

    // The in-flight model calls do carry the text (so the capture sees
    // plaintext when it's there): the message, and the composed system
    // prompt with both the custom instructions and the chat prompt.
    const sends = keyed.filter((c) => IN_FLIGHT.some((re) => re.test(c.key))).map((c) => JSON.parse(c.body))
    expect(sends.some((s) => String(s.message).includes(SECRETS.message))).toBe(true)
    expect(sends.some((s) => String(s.system_prompt).includes(SECRETS.instructions) && String(s.system_prompt).includes(SECRETS.systemPrompt))).toBe(true)

    // --- At rest ----------------------------------------------------------
    const chatJson = JSON.stringify(await getChatData(page, token, chatId))
    const treeJson = JSON.stringify(await getMessageTree(page, token, chatId))
    const settingsJson = JSON.stringify(await (await page.request.get(`${API_URL}/users/me/settings`, { headers: authHeaders(token) })).json())
    for (const [label, json] of [['chat', chatJson], ['tree', treeJson], ['settings', settingsJson]] as const) {
      expectNoSecrets(`stored ${label}`, json, all)
    }
    expect(first.userMessageId).toBeTruthy()
  } finally {
    await close()
  }
})
