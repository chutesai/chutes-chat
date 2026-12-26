import { readFileSync } from 'node:fs'
import type { Page, Route } from '@playwright/test'
import { test, expect } from './fixtures'
import {
  createChat,
  getComposer,
  getMessageList,
  messageRow,
  openChatById,
  submitMessage,
  uniqueSuffix,
  waitForAssistantStore,
  waitForChatReady,
  waitForGenerationToSettle,
} from './helpers'
import { lastMessage, requireMediaRoutes } from './media-helpers'

/**
 * Video mode and the media image models, against a mocked media API
 * (`/models/media`, `/media/generate`, `/media/jobs/*`): the catalog decides
 * what shows; a video job is polled through its states and its result is
 * stored as an encrypted generated file that plays and downloads, after a
 * reload too. A job that was stopped is followed to its end, one that runs
 * during a reload is found again, and a video that can't be stored is
 * offered as a download. An empty catalog shows no Video mode. Screenshots
 * go to E2E_SHOTS_DIR when it is set.
 */

const JOB = '6a0c1e3f-8b2d-4c5e-9f71-0a2b3c4d5e6f'
const VIDEO = readFileSync(new URL('./fixtures/sample-video.webm', import.meta.url))
const SHOTS = process.env.E2E_SHOTS_DIR
const MODEL = 'example/video-model'
const LARGE = 'example/video-model-large'

// An answer of GET /models/media, with made-up models, limits and prices.
const RATIOS = ['1:1', '16:9', '9:16', 'adaptive']
const videoModel = (id: string, name: string, usd: Record<string, number>, upTo = false) => ({
  id, name, kind: 'video',
  durations: Array.from({ length: 10 }, (_, i) => i + 3), default_duration: 5, resolutions: ['480p', '720p', '1080p'], default_resolution: '720p',
  aspect_ratios: RATIOS, default_aspect_ratio: '1:1', prompt_max_length: 2000, sound: true, first_frame: true,
  pricing: { unit: 'second', usd: usd['1080p'], by_resolution: usd, ...(upTo ? { up_to: true } : {}) },
})
const CATALOG = {
  models: [
    videoModel(MODEL, 'Example video', { '480p': 0.03, '720p': 0.05, '1080p': 0.12 }),
    videoModel(LARGE, 'Example video large', { '480p': 0.0425, '720p': 0.0925, '1080p': 0.1875 }, true),
    { id: 'example/image-model', name: 'Example image', kind: 'image', prompt_max_length: 2000, pricing: { unit: 'image', usd: 0.125 } },
  ],
  defaults: { video: MODEL, image: 'example/image-model' },
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  // Off every control, so no hover or colour transition is caught mid-way.
  await page.mouse.move(1, 1)
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

/** The mocked media API. `state.status` is what the job's next status reads answer. */
async function mockMedia(page: Page, options: { catalog?: unknown; status?: string; refuse?: { status: number; detail: string } } = {}) {
  const state = { status: options.status ?? 'running', generate: [] as Array<Record<string, unknown>>, polls: 0, cancels: 0, artifacts: 0 }
  await page.route('**/api/chat/models/media', (route) => route.fulfill({ json: options.catalog ?? CATALOG }))
  await page.route('**/api/chat/media/generate', async (route) => {
    state.generate.push(route.request().postDataJSON())
    if (options.refuse) return route.fulfill({ status: options.refuse.status, json: { detail: options.refuse.detail } })
    return route.fulfill({ json: { job: { id: JOB, status: 'submitted', model: MODEL, kind: 'video' } } })
  })
  await page.route(`**/api/chat/media/jobs/${JOB}`, (route) => {
    state.polls += 1
    const done = state.status === 'succeeded'
    return route.fulfill({
      json: {
        id: JOB, status: state.status, done, error: null, charge: done ? 0.24 : ['failed', 'cancelled'].includes(state.status) ? 0 : null,
        artifacts: done ? [{ index: 0, content_type: 'video/webm', size_bytes: null, kind: 'video', available: true, expires_at: new Date(Date.now() + 20 * 3600_000).toISOString() }] : [],
      },
    })
  })
  await page.route(`**/api/chat/media/jobs/${JOB}/cancel`, (route: Route) => {
    state.cancels += 1
    return route.fulfill({ status: 202, json: { id: JOB, status: 'running', cancellation: 'requested' } })
  })
  await page.route(`**/api/chat/media/jobs/${JOB}/artifacts/0`, (route) => {
    state.artifacts += 1
    return route.fulfill({ body: VIDEO, contentType: 'video/webm', headers: { 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment' } })
  })
  return state
}

async function videoChat(page: Page, options: Parameters<typeof mockMedia>[1] = {}) {
  const token = await requireMediaRoutes(page)
  const state = await mockMedia(page, options)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Video' }).click()
  await expect(page.getByTestId('video-options')).toBeVisible()
  return { state, chat }
}

async function send(page: Page, prompt: string) {
  const input = getComposer(page)
  await input.fill(prompt)
  await submitMessage(page, input)
}

const status = (page: Page) => page.getByTestId('video-job-status')

test('makes a video, stores it encrypted, plays it after a reload, and deletes it with its chat', async ({ page }) => {
  test.setTimeout(120_000)
  const { state, chat } = await videoChat(page)
  const options = page.getByTestId('video-options')
  await expect(options.getByRole('combobox', { name: 'Video model' }).locator('option')).toHaveText(['Example video · Non-TEE', 'Example video large · Non-TEE'])
  await expect(options.getByRole('combobox', { name: 'Resolution' }).locator('option')).toHaveText(['480p', '720p', '1080p'])
  await expect(options.getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('16:9')
  const note = page.getByTestId('media-trust-note')
  await expect(note).toContainText('Non-TEE. Not end-to-end encrypted.')
  await expect(page.getByTestId('media-price')).toHaveText('5 seconds at $0.05 per second: $0.25.')
  // The price follows the choices; the second model's is an upper bound.
  await options.getByRole('combobox', { name: 'Video model' }).selectOption(LARGE)
  await expect(page.getByTestId('media-price')).toHaveText('5 seconds at up to $0.0925 per second: up to $0.4625.')
  await options.getByRole('combobox', { name: 'Video model' }).selectOption(MODEL)
  await options.getByRole('combobox', { name: 'Resolution' }).selectOption('480p')
  await options.getByRole('combobox', { name: 'Duration' }).selectOption('8')
  await options.getByRole('combobox', { name: 'Aspect ratio' }).selectOption('9:16')
  await options.getByRole('button', { name: 'Sound' }).click()
  await expect(page.getByTestId('media-price')).toHaveText('8 seconds at $0.03 per second: $0.24.')
  await shot(page, 'video-mode-composer')

  const stored = waitForAssistantStore(page, 60_000)
  await send(page, `a paper boat on a pond ${uniqueSuffix()}`)
  await expect(status(page)).toBeVisible()
  await expect(page.getByTestId('video-job-phase')).toHaveText(/Queued|Generating/)
  await shot(page, 'video-job-running')
  state.status = 'succeeded'
  const reply = await stored
  await waitForGenerationToSettle(page, 60_000)

  expect(state.generate).toHaveLength(1)
  expect(state.generate[0]).toMatchObject({ model: MODEL, duration: 8, resolution: '480p', aspect_ratio: '9:16', sound: false })
  const row = messageRow(page, reply.id)
  await expect(row.getByTestId('generated-video')).toHaveAttribute('src', /^blob:/)
  await expect(row).toContainText('8 s · 480p · 9:16 · cost $0.24')
  await expect(status(page)).toHaveCount(0)
  await shot(page, 'video-reply')

  const download = page.waitForEvent('download')
  await row.getByRole('button', { name: /Download video-1/ }).click()
  expect((await download).suggestedFilename()).toMatch(/\.webm$/)

  // Stored: after a reload it decrypts from the encrypted file store, and the job is asked for nothing.
  const before = { ...state }
  await page.reload()
  await waitForChatReady(page)
  const player = lastMessage(page, 'assistant').getByTestId('generated-video')
  await expect(player).toHaveAttribute('src', /^blob:/, { timeout: 20_000 })
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThanOrEqual(1)
  expect({ polls: state.polls, artifacts: state.artifacts }).toEqual({ polls: before.polls, artifacts: before.artifacts })

  // Deleting the chat deletes the file.
  const listed = async () => (await (await page.request.get(`${new URL(page.url()).origin}/api/chat/files?purpose=generated`)).json()).files.filter((file: { chat_id: string }) => file.chat_id === chat.id).length
  expect(await listed()).toBe(1)
  await page.getByRole('button', { name: 'Chat actions' }).click()
  await page.getByRole('menuitem', { name: 'Delete chat' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(listed).toBe(0)
})

test('starts a video from an attached picture', async ({ page }) => {
  const { state } = await videoChat(page, { status: 'succeeded' })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await page.locator('input[type=file]').setInputFiles({ name: 'boat.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByTestId('video-options').getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('adaptive')
  const stored = waitForAssistantStore(page, 60_000)
  await send(page, 'it sails away')
  await stored
  expect(state.generate[0]).toMatchObject({ aspect_ratio: 'adaptive', first_frame: expect.stringMatching(/^data:image\//) })
})

test('Stop warns first, frees the composer, and shows the video that was finished and charged anyway', async ({ page }) => {
  test.setTimeout(120_000)
  const { state } = await videoChat(page)
  await send(page, `a lantern in fog ${uniqueSuffix()}`)
  await status(page).getByRole('button', { name: 'Stop' }).click()
  await expect(status(page)).toContainText('Stop waiting? The video may still be finished and charged.')
  // The focus is on the safe answer, and goes back to Stop with it.
  await expect(page.getByRole('button', { name: 'Keep waiting' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(status(page).getByRole('button', { name: 'Stop' })).toBeFocused()
  await page.keyboard.press('Enter')
  await shot(page, 'video-stop-question')
  expect(state.cancels).toBe(0)
  await page.getByRole('button', { name: 'Yes, stop' }).click()
  await expect(status(page)).toContainText('It may still be finished and charged.')
  await waitForGenerationToSettle(page)
  expect(state.cancels).toBe(1)
  await shot(page, 'video-stopping')
  const stored = waitForAssistantStore(page, 60_000)
  state.status = 'succeeded'
  await stored
  await expect(lastMessage(page, 'assistant')).toContainText('cost $0.24')
  await expect(page.getByTestId('media-note')).toContainText('The video was finished and charged anyway.')
  await shot(page, 'video-finished-anyway')
  expect(state.generate).toHaveLength(1)
})

test('a stopped job whose own status is cancelled says what it cost', async ({ page }) => {
  const { state } = await videoChat(page)
  await send(page, `a kite ${uniqueSuffix()}`)
  await status(page).getByRole('button', { name: 'Stop' }).click()
  await page.getByRole('button', { name: 'Yes, stop' }).click()
  state.status = 'cancelled'
  await expect(page.getByTestId('media-note')).toContainText('The job was cancelled. You weren’t charged.', { timeout: 20_000 })
  await expect(page.getByTestId('generated-video')).toHaveCount(0)
})

test('a video made while another chat was open is in its chat, and one after which the chat went on is offered', async ({ page }) => {
  test.setTimeout(120_000)
  const { state, chat } = await videoChat(page)
  const token = await requireMediaRoutes(page)
  const other = await createChat(page, token)
  await send(page, `a lighthouse ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await expect(page.getByTestId('chat-video')).toHaveText('Video to come')
  await openChatById(page, other.id)
  await expect(status(page)).toHaveCount(0)
  // The other chat can be written in meanwhile.
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Chat' }).click()
  const elsewhere = waitForAssistantStore(page, 60_000)
  await send(page, `hello there ${uniqueSuffix()}`)
  await elsewhere
  await waitForGenerationToSettle(page, 60_000)
  await openChatById(page, chat.id)
  await expect(status(page)).toBeVisible()
  const stored = waitForAssistantStore(page, 60_000)
  state.status = 'succeeded'
  await stored
  await expect(lastMessage(page, 'assistant').getByTestId('generated-video')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 })
  await expect(page.getByTestId('chat-video')).toHaveCount(0)

  // Once more, but the conversation goes on before the second video is done.
  state.status = 'running'
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Video' }).click()
  await send(page, `a harbour ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await openChatById(page, other.id)
  await openChatById(page, chat.id)
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Chat' }).click()
  const reply = waitForAssistantStore(page, 60_000)
  await send(page, `and something else ${uniqueSuffix()}`)
  await reply
  await waitForGenerationToSettle(page, 60_000)
  state.status = 'succeeded'
  await expect(page.getByTestId('media-note')).toContainText('The video you asked for here is ready.', { timeout: 30_000 })
  await expect(getMessageList(page)).toContainText('and something else')
  await expect(page.getByTestId('chat-video')).toHaveText('Video ready')
  await shot(page, 'video-waits')
  const shown = waitForAssistantStore(page, 60_000)
  await page.getByTestId('media-note').getByRole('button', { name: 'Show video' }).click()
  await shown
  await expect(lastMessage(page, 'assistant').getByTestId('generated-video')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 })
  expect(state.generate).toHaveLength(2)
  expect(state.artifacts).toBe(2)
})

test('a video that ends while its chat is closed is there afterwards, and hides nothing written after it', async ({ page }) => {
  test.setTimeout(120_000)
  const { state, chat } = await videoChat(page)
  const other = await createChat(page, await requireMediaRoutes(page))
  const endedElsewhere = async () => {
    await openChatById(page, other.id)
    const stored = waitForAssistantStore(page, 60_000)
    state.status = 'succeeded'
    await stored
    await openChatById(page, chat.id)
    state.status = 'running'
  }
  await send(page, `a lighthouse ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await endedElsewhere()
  await expect(lastMessage(page, 'assistant').getByTestId('generated-video')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 })

  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Video' }).click()
  await send(page, `a harbour ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await openChatById(page, other.id)
  await openChatById(page, chat.id)
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Chat' }).click()
  const reply = waitForAssistantStore(page, 60_000)
  await send(page, `and something else ${uniqueSuffix()}`)
  await reply
  await waitForGenerationToSettle(page, 60_000)
  await endedElsewhere()
  await expect(getMessageList(page)).toContainText('and something else')
  await expect(getMessageList(page).getByTestId('generated-video-item')).toHaveCount(1)
  expect(state.generate).toHaveLength(2)
})

test('signing out asks first while a video is being made', async ({ page }) => {
  await videoChat(page)
  await send(page, `a bridge ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await page.getByRole('button', { name: 'Sign out' }).click()
  const dialog = page.getByTestId('app-dialog')
  await expect(dialog).toContainText('If you sign out, Chat loses track of it, and it may still be charged.')
  await shot(page, 'video-sign-out')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(status(page)).toBeVisible()
})

test('finds a running job again after a reload and starts no second one', async ({ page }) => {
  test.setTimeout(120_000)
  const { state } = await videoChat(page)
  const prompt = `a comet over a lake ${uniqueSuffix()}`
  await send(page, prompt)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  // Ids and settings only: never the prompt.
  const kept = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('chutes_chat_video_jobs:')).map(([, value]) => value).join())
  expect(kept).toContain(JOB)
  expect(kept).not.toContain('comet')
  await page.reload()
  await waitForChatReady(page)
  await expect(status(page)).toBeVisible({ timeout: 20_000 })
  const stored = waitForAssistantStore(page, 60_000)
  state.status = 'succeeded'
  await stored
  await expect(lastMessage(page, 'assistant').getByTestId('generated-video')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 })
  expect(state.generate).toHaveLength(1)
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('chutes_chat_video_jobs:')))).toEqual([])
})

test('a video that can’t be stored is offered as a download, and once more', async ({ page }) => {
  test.setTimeout(120_000)
  const { state } = await videoChat(page, { status: 'succeeded' })
  let full = true
  await page.route('**/api/chat/files', (route) => (full && route.request().method() === 'POST'
    ? route.fulfill({ status: 413, json: { detail: 'Your file storage is full (2 GB). Delete files in the library to make room.' } })
    : route.fallback()))
  await send(page, `a windmill ${uniqueSuffix()}`)
  const banner = page.getByTestId('image-generation-error')
  await expect(banner).toContainText(/The video couldn’t be saved here\. Your file storage is full \(2 GB\)\..*Download it until /, { timeout: 30_000 })
  await shot(page, 'video-not-saved')
  const download = page.waitForEvent('download')
  await banner.getByTestId('media-download').click()
  expect((await download).suggestedFilename()).toMatch(/^video\./)
  full = false
  const stored = waitForAssistantStore(page, 60_000)
  await banner.getByRole('button', { name: 'Try again' }).click()
  await stored
  await expect(banner).toHaveCount(0)
  expect(state.generate).toHaveLength(1)
})

test('a video larger than a chat stores is offered as a download at once, and again when its chat is opened', async ({ page }) => {
  const { chat } = await videoChat(page, { status: 'succeeded' })
  const options = page.getByTestId('video-options')
  await options.getByRole('combobox', { name: 'Resolution' }).selectOption('1080p')
  await options.getByRole('combobox', { name: 'Duration' }).selectOption('12')
  await expect(page.getByTestId('size-note')).toHaveCount(0)
  let reads = 0
  await page.route(`**/api/chat/media/jobs/${JOB}/artifacts/0`, (route) => {
    // The page asks for the file and lets go of it as soon as it knows the size. The download is a navigation of its own.
    if (route.request().resourceType() === 'fetch') {
      reads += 1
      return route.fulfill({ body: VIDEO, contentType: 'video/webm', headers: { 'Content-Length': String(320 * 1024 * 1024) } })
    }
    return route.fulfill({ body: VIDEO, contentType: 'video/webm', headers: { 'Content-Disposition': 'attachment' } })
  })
  await send(page, `a waterfall ${uniqueSuffix()}`)
  const note = page.getByTestId('media-note')
  await expect(note).toContainText(/This video has 320 MB, more than the 200 MB a chat stores\. Download it until /, { timeout: 30_000 })
  await expect(note.getByRole('button', { name: /Retry|Try again/ })).toHaveCount(0)
  await expect(page.getByTestId('chat-video')).toHaveText('Video ready')
  await shot(page, 'video-too-large')
  const download = page.waitForEvent('download')
  await note.getByTestId('media-download').click()
  expect((await download).suggestedFilename()).toMatch(/^video\./)
  await page.reload()
  await waitForChatReady(page)
  await expect(note).toContainText('This video has 320 MB')
  expect(reads).toBe(1)
  expect(new URL(page.url()).search).toContain(chat.id)
})

test('after a reload the list of chats promises no video that failed, and its chat says what happened', async ({ page }) => {
  test.setTimeout(120_000)
  const { state, chat } = await videoChat(page)
  const other = await createChat(page, await requireMediaRoutes(page))
  await send(page, `a tram ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await openChatById(page, other.id)
  await expect(page.getByTestId('chat-video')).toHaveText('Video to come')
  // Still being made: a reload changes nothing.
  await page.reload()
  await waitForChatReady(page)
  await expect(page.getByTestId('chat-video')).toHaveText('Video to come')
  state.status = 'failed'
  await page.reload()
  await waitForChatReady(page)
  await expect(page.getByTestId('chat-video')).toHaveCount(0)
  await openChatById(page, chat.id)
  await expect(page.getByTestId('media-note').or(page.getByTestId('image-generation-error'))).toContainText('This video couldn’t be made. You weren’t charged.', { timeout: 20_000 })
  expect(state.generate).toHaveLength(1)
})

test('a second tab stops promising a video once the first one has found that it failed', async ({ page }) => {
  test.setTimeout(120_000)
  const { state } = await videoChat(page)
  const other = await createChat(page, await requireMediaRoutes(page))
  await send(page, `a ferry ${uniqueSuffix()}`)
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  const second = await page.context().newPage()
  await second.clock.install()
  const theirs = await mockMedia(second)
  await openChatById(second, other.id)
  await expect(second.getByTestId('chat-video')).toHaveText('Video to come')
  state.status = 'failed'
  await expect(page.getByTestId('image-generation-error')).toContainText('This video couldn’t be made.', { timeout: 20_000 })
  const read = theirs.polls
  await second.clock.fastForward(61_000)
  await expect(second.getByTestId('chat-video')).toHaveCount(0)
  // The first tab has forgotten the job: there was nothing to read here.
  expect(theirs.polls).toBe(read)
  await second.close()
})

test('says in plain words why a video was refused or not made', async ({ page }) => {
  const detail = 'Several of your videos are still being made. Wait until one is done.'
  const { state } = await videoChat(page, { refuse: { status: 429, detail } })
  await send(page, `a train ${uniqueSuffix()}`)
  const banner = page.getByTestId('image-generation-error')
  await expect(banner).toContainText(`Example video: ${detail}`)
  await expect(banner.getByTestId('media-download')).toHaveCount(0)
  expect(state.polls).toBe(0)
  await page.unroute('**/api/chat/media/generate')
  await page.route('**/api/chat/media/generate', (route) => route.fulfill({ json: { job: { id: JOB, status: 'submitted', model: MODEL, kind: 'video' } } }))
  state.status = 'failed'
  await banner.getByRole('button', { name: 'Retry' }).click()
  await expect(banner).toContainText('This video couldn’t be made. You weren’t charged. If it happens again, change the description.', { timeout: 20_000 })
})

test('phone: an incognito video says what a reload costs, and leaves nothing in this browser', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await requireMediaRoutes(page)
  await mockMedia(page)
  await page.goto('/')
  await waitForChatReady(page)
  await page.getByTestId('incognito-toggle').click()
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Video' }).click()
  await expect(page.getByTestId('media-trust-note')).toContainText('and the servers keep it for download for 23 hours. If you leave or reload while it is being made, it is lost here and may still be charged.')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await shot(page, 'video-incognito-phone')
  await send(page, 'a secret garden')
  await expect(page.getByTestId('video-job-phase')).toHaveText('Generating', { timeout: 15_000 })
  await shot(page, 'video-running-phone')
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))
  expect(stored).not.toContain(JOB)
  expect(stored).not.toContain('secret garden')
})

test('lists the media image models in image mode as Non-TEE, beside the TEE ones', async ({ page }) => {
  const token = await requireMediaRoutes(page)
  await mockMedia(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await page.getByRole('group', { name: 'Composer mode' }).getByRole('button', { name: 'Image' }).click()
  const picker = page.getByRole('combobox', { name: 'Image model' })
  await expect(picker).toBeEnabled({ timeout: 20_000 })
  const labels = await picker.locator('option').allTextContents()
  expect(labels).toContain('Z-Image Turbo · TEE')
  expect(labels).toContain('Example image · Non-TEE')
  await picker.selectOption('generate:example/image-model')
  await expect(page.getByTestId('media-trust-note')).toContainText('Non-TEE. Not end-to-end encrypted.')
  await expect(page.getByTestId('media-price')).toHaveText('$0.125 per image.')
})

test('shows nothing of video while the catalog lists no media model', async ({ page }) => {
  const token = await requireMediaRoutes(page)
  await mockMedia(page, { catalog: { models: [], defaults: { video: null, image: null } } })
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  const modes = page.getByRole('group', { name: 'Composer mode' })
  await expect(modes.getByRole('button', { name: 'Image' })).toBeVisible()
  await expect(modes.getByRole('button', { name: 'Video' })).toHaveCount(0)
  const main = page.getByTestId('chat-main')
  await expect(main).not.toContainText(/video/i)
  // A video mode remembered from before goes back to Chat.
  await page.evaluate(() => localStorage.setItem('chutes_chat_ui_memory', JSON.stringify({ composerMode: 'video' })))
  await page.reload()
  await waitForChatReady(page)
  await expect(modes.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true')
  await expect(main).not.toContainText(/video/i)
  await shot(page, 'no-media-models')
})
