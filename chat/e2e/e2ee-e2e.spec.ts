import { writeFileSync } from 'node:fs'
import type { Browser, Page, Request, TestInfo } from '@playwright/test'
import { test, expect } from './fixtures'
import { API_URL, BASE_URL, getAccessToken, getComposer, getGraphSnapshot, signInWithTestLoginAndSetPin, stopButton, submitMessage, uniqueSuffix, waitForAssistantStore, waitForGenerationToSettle } from './helpers'
import { pickModel } from './chat-test-utils'
import { lastMessage } from './media-helpers'

/**
 * End-to-end encrypted inference: accounts of the backend's E2E cohort
 * (e2e-backend.sh) run TEE models from the browser against the stand-in Chutes API (the backend's stub_chutes.py),
 * whose E2E v1 instances open and seal for real and whose evidence is signed under the Playwright build's test root
 * (chat/e2e/stub/attest_signer.py, lib/e2e/test-attest.ts). The attestation worker, the relay, the cache of evidence,
 * Intel's and NVIDIA's relays and the stream reader all run; only Intel's and NVIDIA's signatures are stood in for.
 *
 * The stub's behaviour switches are one file for the run, so this file runs its tests one at a time.
 */

test.describe.configure({ mode: 'serial' })

const STUB_MODEL = 'stub/model-TEE'
const UNSIGNED_MODEL = 'stub/other-TEE'
const SWAPPED_MODEL = 'stub/swapped-TEE'
const PLAIN_MODEL = 'Mock/Alt-1'
const RUN_DIR = process.env.E2E_RUN_DIR || `/var/tmp/chutes-chat-e2e-${process.env.E2E_BACKEND_PORT || 8340}`
const BEHAVIOUR = `${RUN_DIR}/stub-behaviour.json`
const INSTANCE = (i: number) => `9f8e7d6c-5b4a-4321-8765-0fedcba9876${i}`

function behaviour(value: Record<string, unknown>) {
  writeFileSync(BEHAVIOUR, JSON.stringify(value))
}

/** The evidence prefetch job, as Cloud Scheduler calls it through the chat Worker (bearer, no cookie, no Origin). */
async function prefetchEvidence() {
  const response = await fetch(`${BASE_URL}/api/chat/jobs/e2e-evidence`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.E2E_JOBS_SECRET}` } })
  expect(response.status, await response.text()).toBe(200)
}

let accountIndex = 0

let current: { page: Page; console: string[]; close: () => Promise<void> } | null = null

/** A fresh account in the E2E cohort (test-chutes-e2ee-N), signed in with its PIN set. */
async function cohortPage(browser: Browser, testInfo: TestInfo): Promise<{ page: Page; close: () => Promise<void> }> {
  accountIndex += 1
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  const page = await context.newPage()
  const console: string[] = []
  page.on('console', (message) => console.push(`${message.type()}: ${message.text()}`))
  page.on('pageerror', (error) => console.push(`pageerror: ${error.message}`))
  page.on('response', (response) => {
    if (response.status() >= 400 || /\/e2e\/|__e2e|\.wasm/.test(response.url())) console.push(`http ${response.status()} ${response.request().method()} ${response.url()}`)
  })
  page.on('worker', (worker) => {
    console.push(`worker started ${worker.url()}`)
    worker.on('console', (message) => console.push(`worker ${message.type()}: ${message.text()}`))
    worker.on('close', () => console.push(`worker closed ${worker.url()}`))
  })
  page.on('requestfailed', (request) => console.push(`failed ${request.method()} ${request.url()} ${request.failure()?.errorText}`))
  // Toasts go away after a few seconds: keep what they said.
  void page.exposeFunction('__e2eeToast', (text: string) => console.push(`toast: ${text}`)).then(() => page.addInitScript(() => {
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('[role="alert"], [role="status"]')) {
        const text = (node as HTMLElement).innerText
        if (text && !(node as HTMLElement).dataset.e2eeSeen) {
          ;(node as HTMLElement).dataset.e2eeSeen = '1'
          ;(window as unknown as { __e2eeToast: (t: string) => void }).__e2eeToast(text)
        }
      }
    }).observe(document, { subtree: true, childList: true })
  }))
  current = { page, console, close: () => context.close() }
  await signInWithTestLoginAndSetPin(page, `e2ee-${accountIndex}${testInfo.retry ? `-r${testInfo.retry}` : ''}`)
  // afterEach closes it (after keeping its screenshot and console when the test failed).
  return { page, close: async () => {} }
}

test.afterEach(async ({}, testInfo) => {
  if (!current) return
  if (testInfo.status !== testInfo.expectedStatus) {
    await testInfo.attach('cohort-page', { body: await current.page.screenshot().catch(() => Buffer.alloc(0)), contentType: 'image/png' })
    writeFileSync(testInfo.outputPath('cohort-console.txt'), current.console.join('\n'))
  }
  await current.close()
  current = null
})

/** Every request the page makes, with its body (to check that nothing leaves in plaintext). */
function recordRequests(page: Page): Request[] {
  const seen: Request[] = []
  page.on('request', (request) => seen.push(request))
  return seen
}

function bodiesContain(requests: Request[], text: string): string[] {
  return requests.filter((request) => (request.postDataBuffer() ?? Buffer.alloc(0)).includes(Buffer.from(text))).map((request) => request.url())
}

const invokes = (requests: Request[]) => requests.filter((request) => request.url().endsWith('/api/chat/e2e/invoke'))
/** The instances the sealed calls went to, in order: a message's (its answer is a stream) or those of a chat's title (no stream). */
const sentTo = (requests: Request[], what: 'message' | 'title') => invokes(requests)
  .filter((request) => request.headers()['x-e2e-stream'] === String(what === 'message')).map((request) => request.headers()['x-instance-id'])

async function send(page: Page, text: string) {
  const input = getComposer(page)
  await expect(input).toBeEnabled({ timeout: 30_000 })
  await input.fill(text)
  await submitMessage(page, input)
}

test.beforeEach(async () => {
  behaviour({})
  await prefetchEvidence()
})

test('a TEE chat runs end to end encrypted: only ciphertext leaves the browser, and the reply records what served it', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    await pickModel(page, 'Model', STUB_MODEL)
    await expect(page.getByTestId('e2e-status')).toHaveAttribute('data-privacy', 'e2e')
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Chutes Chat · end-to-end encrypted')

    const secret = `hello private world ${uniqueSuffix()}`
    const stored = waitForAssistantStore(page)
    await send(page, secret)
    for (let i = 0; i < 4; i += 1) {
      await page.waitForTimeout(3000)
      current?.console.push(`snapshot ${JSON.stringify(await getGraphSnapshot(page))} stop=${await stopButton(page).isVisible()}`)
    }
    await stored
    await waitForGenerationToSettle(page)

    const reply = lastMessage(page, 'assistant')
    await expect(reply).toContainText(`echo: ${secret}`)
    await expect(reply.getByTestId('e2e-badge')).toBeVisible()

    // The relay carried the call; the server's plaintext route was never used, and no body anywhere held the text.
    const calls = invokes(requests)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]!.headers()['content-type']).toBe('application/octet-stream')
    expect(calls[0]!.headers()['x-e2e-path']).toBe('/v1/chat/completions')
    expect(requests.some((request) => request.url().includes('/messages/send'))).toBe(false)
    expect(bodiesContain(requests, secret)).toEqual([])

    // The verification drawer: the level and the attested GPU count.
    await page.getByTestId('e2e-details').click()
    const drawer = page.getByTestId('e2e-drawer')
    await expect(drawer.getByTestId('e2e-verdict')).toContainText('Verified: key bound to an attested TEE VM')
    await expect(drawer.getByTestId('e2e-gpus')).toContainText('1 of 8 GPUs attested')
    await page.keyboard.press('Escape')

    // The record is inside the reply's ciphertext: it comes back after a reload.
    await page.reload()
    await expect(lastMessage(page, 'assistant').getByTestId('e2e-badge')).toBeVisible({ timeout: 30_000 })
    // The title came from an end-to-end encrypted call to the title model too.
    await expect(page.locator('header button[title="Rename chat"]')).toContainText('echo:', { timeout: 30_000 })
  } finally {
    await close()
  }
})

test('an incognito chat with a TEE model runs end to end encrypted and stores nothing', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    const token = await getAccessToken(page)
    await pickModel(page, 'Model', STUB_MODEL)
    await page.getByTestId('incognito-toggle').click()
    await expect(page.getByTestId('incognito-indicator')).toBeVisible()
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Incognito chat · end-to-end encrypted')
    await expect(page.getByTestId('e2e-status')).toHaveAttribute('data-privacy', 'e2e')

    const secret = `incognito private ${uniqueSuffix()}`
    await send(page, secret)
    const reply = lastMessage(page, 'assistant')
    await expect(reply).toContainText(`echo: ${secret}`, { timeout: 60_000 })
    await waitForGenerationToSettle(page)
    await expect(reply.getByTestId('e2e-badge')).toBeVisible()

    // The relay carried ciphertext only; nothing was stored, titled or sent to the plaintext route.
    expect(invokes(requests).length).toBeGreaterThan(0)
    expect(bodiesContain(requests, secret)).toEqual([])
    const writes = requests.filter((request) => request.method() !== 'GET').map((request) => new URL(request.url()).pathname)
    expect(writes.filter((path) => /\/api\/chat\/(messages\/(store|send)|chats|files|titles)/.test(path))).toEqual([])
    const chats = await page.request.get(`${API_URL}/chats/`, { headers: { 'X-CSRF-Token': token } })
    expect(await chats.json()).toEqual([])

    await page.reload()
    await expect(getComposer(page)).toBeEnabled({ timeout: 60_000 })
    await expect(page.getByTestId('chat-main')).not.toContainText(secret)
    await expect(page.getByTestId('incognito-indicator')).toHaveCount(0)
  } finally {
    await close()
  }
})

test('nothing is sent when the instances do not verify (unsigned quotes, or evidence for another key)', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    await pickModel(page, 'Model', UNSIGNED_MODEL)
    await send(page, `not for anyone ${uniqueSuffix()}`)
    await expect(page.getByText(/Nothing was sent\./).first()).toBeVisible({ timeout: 60_000 })
    await waitForGenerationToSettle(page)

    await pickModel(page, 'Model', SWAPPED_MODEL)
    await send(page, `nor this ${uniqueSuffix()}`)
    await expect(page.getByText(/did not pass verification \(key_binding\)\. Nothing was sent\./).first()).toBeVisible({ timeout: 60_000 })
    expect(invokes(requests)).toEqual([])
    expect(requests.some((request) => request.url().includes('/messages/send'))).toBe(false)
  } finally {
    await close()
  }
})

test('an instance at capacity fails over to another verified one', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    // Chat picks one of the two instances at random: whichever the message goes to first is full.
    let full: string | undefined
    await page.route('**/api/chat/e2e/invoke', async (route) => {
      if (!full) {
        full = route.request().headers()['x-instance-id']!
        behaviour({ instance_status: { [full]: 429 } })
      }
      await route.continue()
    })
    await pickModel(page, 'Model', STUB_MODEL)
    const stored = waitForAssistantStore(page)
    await send(page, 'fail over please')
    await stored
    await expect(lastMessage(page, 'assistant')).toContainText('echo: fail over please')
    const other = full === INSTANCE(0) ? INSTANCE(1) : INSTANCE(0)
    // Refused once, then sent to the other one, and never again to the full one.
    expect(sentTo(requests, 'message')).toEqual([full, other])
    // The title is a call of its own, after the answer. It goes to the other one at once: a full instance is avoided for a minute.
    await expect.poll(() => sentTo(requests, 'title')).toEqual([other])
  } finally {
    await close()
  }
})

test('a cut-off stream keeps what arrived, marked; a repeated chunk discards the reply', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    await pickModel(page, 'Model', STUB_MODEL)
    behaviour({ truncate_after: 3 })
    const stored = waitForAssistantStore(page)
    await send(page, 'one two three four five six')
    await stored
    await expect(page.getByText(/cut off before it finished/).first()).toBeVisible({ timeout: 30_000 })
    await expect(lastMessage(page, 'assistant')).toContainText('echo: one')
    await waitForGenerationToSettle(page)

    behaviour({ duplicate_chunk: 1 })
    await send(page, 'seven eight nine')
    await expect(page.getByText(/couldn.t be decrypted and was discarded/).first()).toBeVisible({ timeout: 30_000 })
    await waitForGenerationToSettle(page)
    await expect(lastMessage(page, 'assistant')).not.toContainText('seven eight')
  } finally {
    await close()
  }
})

test('Stop ends the reply and cancels the call on the server by its request id', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    behaviour({ chunk_delay: 0.7 })
    await pickModel(page, 'Model', STUB_MODEL)
    await send(page, 'a slow answer with many words in it to stream')
    await expect(lastMessage(page, 'assistant')).toContainText('echo', { timeout: 30_000 })
    const cancel = page.waitForRequest((request) => request.url().includes('/api/chat/messages/cancel'))
    await stopButton(page).click()
    const cancelled = await cancel
    const invoke = invokes(requests).at(-1)!
    expect(JSON.parse(cancelled.postData() ?? '{}')).toEqual({ request_id: invoke.headers()['x-chat-request-id'] })
    await waitForGenerationToSettle(page)
  } finally {
    await close()
  }
})

test("Chutes' refusals show the chat's own sentences (balance)", async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    behaviour({ status: 402, body: { detail: 'Insufficient balance' } })
    await pickModel(page, 'Model', STUB_MODEL)
    await send(page, 'no money')
    await expect(page.getByText(/Chutes declined the request: your balance .* is too low/).first()).toBeVisible({ timeout: 30_000 })
  } finally {
    await close()
  }
})

test('image mode generates through an end-to-end encrypted image chute', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Image' }).click()
    const picker = page.getByRole('combobox', { name: 'Image model' })
    await expect(picker).toBeEnabled({ timeout: 20_000 })
    await picker.selectOption({ label: 'Z-Image Turbo · TEE' }).catch(async () => picker.selectOption({ index: 0 }))
    const prompt = `a quiet harbour ${uniqueSuffix()}`
    const stored = waitForAssistantStore(page)
    await send(page, prompt)
    await stored
    await waitForGenerationToSettle(page)
    const reply = lastMessage(page, 'assistant')
    await expect(reply.getByTestId('generated-image')).toHaveCount(1, { timeout: 20_000 })
    await expect(reply.getByTestId('e2e-badge')).toBeVisible()
    const call = invokes(requests).at(-1)!
    expect(call.headers()['x-e2e-path']).toBe('/generate')
    expect(call.headers()['x-e2e-stream']).toBe('false')
    expect(bodiesContain(requests, prompt)).toEqual([])
  } finally {
    await close()
  }
})

test('image and video mode promise only what the model picked there does', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const media = (kind: 'image' | 'video') => ({ id: `example/${kind}-model`, name: `Example ${kind}`, kind, pricing: null })
    await page.route('**/api/chat/models/media', (route) => route.fulfill({ json: { models: [media('video'), media('image')], defaults: {} } }))
    await page.reload()
    await pickModel(page, 'Model', STUB_MODEL)
    const main = page.getByTestId('chat-main')
    const header = main.locator('header')
    const mode = (name: string) => page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name }).click()
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Chutes Chat · end-to-end encrypted')
    await expect(header.getByTestId('tee-label')).toHaveText('TEE, end-to-end encrypted')

    // The chat model's encryption says nothing about a video model.
    await mode('Video')
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Chutes Chat · encrypted storage')
    await expect(main).toContainText('This model is not end-to-end encrypted: its servers can read what you send.')
    await expect(main).not.toContainText(/verified TEE instance/)
    await expect(header.getByTestId('tee-label')).toHaveCount(0)
    await expect(header.getByRole('button', { name: /^Model: / })).not.toHaveAccessibleName(/TEE,|Non-TEE/)

    await mode('Image')
    const picker = page.getByRole('combobox', { name: 'Image model' })
    await expect(picker).toBeEnabled({ timeout: 20_000 })
    await picker.selectOption({ label: 'Example image · Non-TEE' })
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Chutes Chat · encrypted storage')
    await expect(main).not.toContainText(/verified TEE instance/)
    // An image model that does run end-to-end encrypted may say so.
    await picker.selectOption({ label: 'Z-Image Turbo · TEE' })
    await expect(page.getByTestId('chat-eyebrow')).toHaveText('Chutes Chat · end-to-end encrypted')
    await expect(header.getByTestId('tee-label')).toHaveCount(0)

    await mode('Chat')
    await expect(header.getByTestId('tee-label')).toHaveText('TEE, end-to-end encrypted')
  } finally {
    await close()
  }
})

test('a model that is not TEE stays on the server path, labelled as not end-to-end encrypted', async ({ browser }, testInfo) => {
  const { page, close } = await cohortPage(browser, testInfo)
  try {
    const requests = recordRequests(page)
    await pickModel(page, 'Model', PLAIN_MODEL)
    await expect(page.getByTestId('e2e-status')).toHaveAttribute('data-privacy', 'stored')
    await expect(page.getByTestId('e2e-status')).toContainText('Not end-to-end encrypted')
    const stored = waitForAssistantStore(page)
    await send(page, 'plain path')
    await stored
    await waitForGenerationToSettle(page)
    expect(requests.some((request) => request.url().includes('/messages/send'))).toBe(true)
    expect(invokes(requests)).toEqual([])
    await expect(lastMessage(page, 'assistant').getByTestId('stored-badge')).toBeVisible()
  } finally {
    await close()
  }
})
