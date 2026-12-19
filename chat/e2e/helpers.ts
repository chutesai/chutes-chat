import { fileURLToPath } from 'node:url'
import { expect, type APIResponse, type Browser, type Locator, type Page } from '@playwright/test'

/**
 * Shared e2e helpers for chutes-chat: chats are created empty (`POST /chats/`)
 * and opened with `/?c=<id>`, every message is ciphertext on the wire, and the
 * app itself adds the `X-Chutes-Chat-Test-Mode` header (it's built with
 * PUBLIC_CHAT_TEST_MODE=true by e2e-frontend.sh).
 *
 * The session is the site's HttpOnly cookie: direct API calls go through the
 * chat Worker (`page.request` shares the page's cookies) with the session's
 * CSRF token, as the app's own writes do.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const FRONTEND_PORT = Number(process.env.E2E_FRONTEND_PORT || 8341)
export const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT || 8340)
export const BASE_URL = `http://localhost:${FRONTEND_PORT}`
/** The chat API, through the chat Worker (the edge secret, chat's cookies only). */
export const API_URL = `${BASE_URL}/api/chat`
export const STORAGE_STATE = fileURLToPath(new URL('./.auth/user.json', import.meta.url))
export const TEST_MODE_HEADER = 'X-Chutes-Chat-Test-Mode'
/** The site's session cookie on http://localhost (chat/worker/rules.ts; `__Host-chutes_chat_session` over https). */
export const SESSION_COOKIE = 'chutes_chat_session'

/** The setup project's account (auth.setup.ts). */
export const E2E_USERNAME = 'e2e-user'
export const E2E_PIN = 'correct-horse-battery'

/** Models in chat/e2e/fixtures/model-catalog.json. */
export const DEFAULT_MODEL = 'Qwen/Qwen3.6-27B-TEE'
export const ALT_MODEL_1 = 'Mock/Alt-1'
export const ALT_MODEL_2 = 'Mock/Alt-2'
/** Takes images and calls tools (attachments, the image tool). */
export const VISION_TOOLS_MODEL = 'Mock/Vision-Tools'

/** What the site API's test-mode LLM stub replies. */
export const BACKEND_STUB_RESPONSE = 'TEST_RESPONSE'

export const uniqueSuffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---------------------------------------------------------------------------
// Retry / response helpers
// ---------------------------------------------------------------------------

export async function withRetry<T>(action: () => Promise<T>, attempts = 3, delayMs = 300): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      lastError = error
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
    }
  }
  throw lastError
}

/** Assert an API response succeeded, with the body in the failure message. */
export async function expectOk(response: APIResponse, label?: string): Promise<void> {
  if (!response.ok()) {
    let body = '<unreadable>'
    try { body = await response.text() } catch { /* swallow */ }
    throw new Error(`${label ?? 'API request'} failed: status=${response.status()} body=${body.slice(0, 500)}`)
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/**
 * The test-mode sign-in plus PIN setup, through the UI. Leaves the page on
 * the chat shell with the data key enrolled. Used by the setup project and
 * by specs that need an account of their own (user-level settings).
 */
export async function signInWithTestLoginAndSetPin(page: Page, username: string, pin: string = E2E_PIN): Promise<void> {
  await page.goto('/signin/')
  const form = page.getByRole('form', { name: 'Test-mode sign-in' })
  await expect(form).toBeVisible({ timeout: 60_000 })
  await form.getByLabel('Fake Chutes username').fill(username)
  await form.getByRole('button', { name: 'Test-mode sign-in' }).click()

  // A new Chutes account goes straight to PIN setup (no terms or sign-up step): setting the PIN accepts the terms.
  await page.waitForURL(/\/setup-pin/, { timeout: 30_000 })
  const terms = page.getByTestId('pin-terms')
  await expect(terms).toHaveText('By setting a PIN, you agree to the Chutes Terms of Service and Privacy Policy.')
  await expect(terms.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', 'https://chutes.ai/terms/')
  await expect(terms.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', 'https://chutes.ai/privacy/')
  await page.getByLabel(/^PIN/).fill(pin)
  await page.getByLabel('Confirm PIN').fill(pin)
  await page.getByRole('button', { name: 'Set PIN' }).click()

  await page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 })
  await waitForChatReady(page)
}

/** A fresh browser context signed in as a brand-new user (isolated user-level settings). */
export async function newSignedInPage(browser: Browser, usernamePrefix: string): Promise<{ page: Page; username: string; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  const page = await context.newPage()
  const username = `${usernamePrefix}-${uniqueSuffix()}`.slice(0, 60)
  await signInWithTestLoginAndSetPin(page, username)
  return { page, username, close: () => context.close() }
}

/**
 * The signed-in page's CSRF token, from the session read through the chat
 * Worker (with the page's cookies). Specs pass it to `authHeaders` for their
 * direct API writes.
 */
export async function getAccessToken(page: Page): Promise<string> {
  const res = await page.request.get(`${API_URL}/session`, { headers: { [TEST_MODE_HEADER]: 'true' } })
  await expectOk(res, 'session read')
  const session = await res.json()
  if (!session.signed_in || typeof session.csrf_token !== 'string') throw new Error('Not signed in: check auth.setup.ts and the storage state')
  return session.csrf_token
}

/** The headers of a direct API call: the session's CSRF token and the site's Origin (writes), and test mode. */
export function authHeaders(csrfToken: string, options: { testMode?: boolean } = {}): Record<string, string> {
  return {
    'X-CSRF-Token': csrfToken,
    Origin: BASE_URL,
    ...(options.testMode !== false ? { [TEST_MODE_HEADER]: 'true' } : {}),
  }
}

// ---------------------------------------------------------------------------
// Test mode setup
// ---------------------------------------------------------------------------

export interface SseStreamOptions {
  chunks?: string[]
  done?: { full_response?: string; finish_reason?: string } | null
  error?: { kind?: string; message?: string }
  contextStats?: Record<string, unknown>
  /** Truncate the joined body to N characters (a transport drop). */
  truncateAfterChars?: number
}

/** A production-shaped `/messages/send` SSE body (start / chunk* / done | error). */
export function buildSseStream(opts: SseStreamOptions = {}): string {
  const chunks = opts.chunks ?? ['Mock streaming response']
  const text = chunks.join('')
  const events: string[] = []
  events.push(`data: ${JSON.stringify({ type: 'start', ...(opts.contextStats ? { context_stats: opts.contextStats } : {}) })}`)
  for (const chunk of chunks) events.push(`data: ${JSON.stringify({ type: 'chunk', content: chunk })}`)
  if (opts.error) {
    events.push(`data: ${JSON.stringify({ type: 'error', kind: opts.error.kind ?? 'stream_incomplete', error: opts.error.message ?? 'Simulated error' })}`)
  } else if (opts.done !== null) {
    events.push(`data: ${JSON.stringify({
      type: 'done',
      full_response: opts.done?.full_response ?? text,
      ...(opts.done?.finish_reason ? { finish_reason: opts.done.finish_reason } : {}),
      ...(opts.contextStats ? { context_stats: opts.contextStats } : {}),
    })}`)
  }
  events.push('')
  const body = events.join('\n\n')
  return opts.truncateAfterChars !== undefined ? body.slice(0, opts.truncateAfterChars) : body
}

const SSE_HEADERS = { 'Content-Type': 'text/event-stream' }

export interface SendMock {
  /** Every `/messages/send` request body, in order. */
  requests: Array<Record<string, any>>
  count: () => number
}

/**
 * Test-mode send stub: `/messages/send` answers `TEST_RESPONSE_<n>`
 * (numbered per page, so siblings are distinguishable)
 * without reaching the backend; `/models/utilization` answers `{}`. The
 * test-mode header itself is added by the app. Message stores, loads,
 * deletes and everything else hit the real backend.
 */
export async function enableTestModeHeaders(page: Page, options: { responseText?: (n: number, body: Record<string, any>) => string } = {}): Promise<SendMock> {
  const requests: Array<Record<string, any>> = []
  page.on('pageerror', (error) => console.error('PAGEERROR:', error.message))
  await page.route('**/api/chat/models/utilization', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/chat/messages/send', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() ?? {}
    requests.push(body)
    const n = requests.length
    const responseText = options.responseText ? options.responseText(n, body) : `TEST_RESPONSE_${n}`
    await route.fulfill({ status: 200, headers: SSE_HEADERS, body: buildSseStream({ chunks: [responseText] }) })
  })
  return { requests, count: () => requests.length }
}

/**
 * Real `/messages/send` against the backend's test-mode stub (context
 * fitting, summaries and stats run for real; the model reply is the stub's
 * `TEST_RESPONSE`). Only utilization is mocked.
 */
export async function useRealSendEndpoint(page: Page): Promise<SendMock> {
  const requests: Array<Record<string, any>> = []
  page.on('pageerror', (error) => console.error('PAGEERROR:', error.message))
  await page.route('**/api/chat/models/utilization', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/chat/messages/send', async (route) => {
    if (route.request().method() === 'POST') requests.push(route.request().postDataJSON() ?? {})
    await route.fallback()
  })
  return { requests, count: () => requests.length }
}

/**
 * A `/messages/send` that streams slowly in the page (Playwright can't
 * fulfill a route progressively): `window.fetch` is wrapped so the request
 * never leaves the browser and the body arrives one chunk every
 * `intervalMs`, honouring the request's AbortSignal like a real stream —
 * so Stop mid-stream behaves as it does against the backend. Call before
 * the page loads.
 */
export async function installSlowSendStream(page: Page, options: { chunks?: number; intervalMs?: number; text?: string } = {}) {
  await page.addInitScript(({ chunks, intervalMs, text }) => {
    const originalFetch = window.fetch.bind(window)
    let calls = 0
    ;(window as any).__e2eSlowSendCalls = () => calls
    ;(window as any).__e2eSlowSendAborts = 0
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!url.includes('/messages/send') || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
        return originalFetch(input, init)
      }
      calls += 1
      const n = calls
      const signal = init?.signal
      const encoder = new TextEncoder()
      let timer: ReturnType<typeof setTimeout> | null = null
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let i = 0
          const send = (frame: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
          const abort = () => {
            if (timer) clearTimeout(timer)
            ;(window as any).__e2eSlowSendAborts += 1
            try { controller.error(new DOMException('The user aborted a request.', 'AbortError')) } catch { /* closed */ }
          }
          if (signal?.aborted) return abort()
          signal?.addEventListener('abort', abort, { once: true })
          send({ type: 'start' })
          const tick = () => {
            if (signal?.aborted) return
            if (i < chunks) {
              send({ type: 'chunk', content: `${text}_${n} part ${i + 1}. ` })
              i += 1
              timer = setTimeout(tick, intervalMs)
              return
            }
            send({ type: 'done', finish_reason: 'stop' })
            controller.close()
          }
          timer = setTimeout(tick, intervalMs)
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
  }, { chunks: options.chunks ?? 40, intervalMs: options.intervalMs ?? 150, text: options.text ?? 'SLOW_STREAM' })
}

/** Mock `/messages/send` to end with an SSE `error` frame of the given kind. */
export async function mockStreamError(page: Page, { kind, message, chunks }: { kind: string; message?: string; chunks?: string[] }) {
  await page.route('**/api/chat/messages/send', (route) =>
    route.fulfill({ status: 200, headers: SSE_HEADERS, body: buildSseStream({ chunks: chunks ?? [], error: { kind, message } }) }))
}

/** Truncate the SSE body partway so the reader sees no `done` (a transport drop). */
export async function mockMidStreamAbort(page: Page, { afterChars = 120 }: { afterChars?: number } = {}) {
  await page.route('**/api/chat/messages/send', (route) =>
    route.fulfill({ status: 200, headers: SSE_HEADERS, body: buildSseStream({ chunks: ['abcdefghij'.repeat(20)], done: null, truncateAfterChars: afterChars }) }))
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

/** An empty chat (`POST /chats/`). Returns the chat row. */
export async function createChat(page: Page, token: string, data: { model?: string; modelSettings?: Record<string, unknown> } = {}): Promise<any> {
  const response = await withRetry(async () => {
    const res = await page.request.post(`${API_URL}/chats/`, {
      headers: authHeaders(token),
      data: { model_settings: { model: data.model ?? DEFAULT_MODEL, ...(data.modelSettings ?? {}) } },
    })
    if (!res.ok()) throw new Error(`Failed to create chat (status ${res.status()}): ${await res.text()}`)
    return res
  })
  return response.json()
}

export async function getChatData(page: Page, token: string, chatId: string): Promise<any> {
  const response = await withRetry(async () => {
    const res = await page.request.get(`${API_URL}/chats/${chatId}`, { headers: authHeaders(token) })
    if (!res.ok()) throw new Error(`Failed to get chat (status ${res.status()})`)
    return res
  })
  return response.json()
}

export async function listChats(page: Page, token: string): Promise<any[]> {
  const res = await page.request.get(`${API_URL}/chats/?limit=200`, { headers: authHeaders(token) })
  await expectOk(res, 'list chats')
  return res.json()
}

export async function updateChatModelSettings(page: Page, token: string, chatId: string, settings: Record<string, unknown>): Promise<any> {
  const res = await page.request.patch(`${API_URL}/chats/${chatId}/model-settings`, { headers: authHeaders(token), data: settings })
  await expectOk(res, 'update model settings')
  return res.json()
}

export async function getMessageRerolls(page: Page, token: string, messageId: string): Promise<any> {
  const response = await withRetry(async () => {
    const res = await page.request.get(`${API_URL}/messages/${messageId}/rerolls`, { headers: authHeaders(token) })
    if (!res.ok()) throw new Error(`Failed to get rerolls (status ${res.status()})`)
    return res
  })
  return response.json()
}

/** The active path rows (`GET /messages/chat/{id}/encrypted`). */
export async function getActivePathMessages(page: Page, token: string, chatId: string): Promise<any[]> {
  const res = await page.request.get(`${API_URL}/messages/chat/${chatId}/encrypted`, { headers: authHeaders(token) })
  await expectOk(res, 'encrypted path')
  const body = await res.json()
  return body.messages ?? body
}

export async function getActiveMessageId(page: Page, token: string, chatId: string): Promise<string | null> {
  const data = await getChatData(page, token, chatId)
  return data.active_message_id ?? null
}

export type TreeNode = {
  id: string
  sender: string
  timestamp: string
  children: TreeNode[]
  parent_message_id?: string | null
  is_on_active_path?: boolean
  [k: string]: unknown
}

/** The whole message tree, stitched across pages. */
export async function getMessageTree(page: Page, token: string, chatId: string): Promise<{ tree: TreeNode[]; active_message_id: string | null; total_messages: number; total_branches: number }> {
  const limit = 100
  const allNodes = new Map<string, TreeNode>()
  let activeMessageId: string | null = null
  let totalMessages = 0
  let totalBranches = 0
  for (let p = 1; p <= 200; p++) {
    const response = await withRetry(async () => {
      const res = await page.request.get(`${API_URL}/messages/chat/${chatId}/tree?page=${p}&limit=${limit}`, { headers: authHeaders(token) })
      if (!res.ok()) throw new Error(`Failed to get message tree (status ${res.status()})`)
      return res
    })
    const body = await response.json()
    activeMessageId = body.active_message_id ?? activeMessageId
    totalMessages = body.total_messages ?? totalMessages
    totalBranches = body.total_branches ?? totalBranches
    const stack: TreeNode[] = [...((body.tree as TreeNode[]) || [])]
    while (stack.length > 0) {
      const node = stack.pop()!
      if (!allNodes.has(node.id)) allNodes.set(node.id, { ...node, children: [] })
      for (const child of node.children || []) stack.push(child)
    }
    if (body.has_next === false || p >= (body.total_pages ?? 1)) break
  }
  const tree: TreeNode[] = []
  for (const node of allNodes.values()) {
    const parentId = node.parent_message_id ?? null
    if (parentId && allNodes.has(parentId)) allNodes.get(parentId)!.children.push(node)
    else tree.push(node)
  }
  const byTimestampThenId = (a: TreeNode, b: TreeNode) =>
    a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  const sortRecursive = (nodes: TreeNode[]) => {
    nodes.sort(byTimestampThenId)
    for (const n of nodes) if (n.children.length > 0) sortRecursive(n.children)
  }
  sortRecursive(tree)
  return { tree, active_message_id: activeMessageId, total_messages: totalMessages, total_branches: totalBranches }
}

export function flattenTree(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = []
  const stack = [...nodes]
  while (stack.length) {
    const node = stack.pop()!
    out.push(node)
    stack.push(...(node.children || []))
  }
  return out
}

export function findPathToNode(nodes: TreeNode[], targetId: string, currentPath: string[] = []): string[] | null {
  for (const node of nodes) {
    const nextPath = [...currentPath, node.id]
    if (node.id === targetId) return nextPath
    const childPath = findPathToNode(node.children || [], targetId, nextPath)
    if (childPath) return childPath
  }
  return null
}

/** The tree has exactly one root (no reroll/send split the conversation). */
export async function assertSingleRootTree(page: Page, token: string, chatId: string, label?: string) {
  const tree = await getMessageTree(page, token, chatId)
  expect(tree.tree.length, label || 'Tree must have exactly one root').toBe(1)
  return tree
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

/**
 * Open a chat: through the app's test hook when the shell is already
 * loaded, otherwise by loading `/?c=<id>` (the real URL route).
 */
export async function openChatById(page: Page, chatId: string) {
  const onApp = page.url().startsWith(BASE_URL) && new URL(page.url()).pathname === '/'
  const hooked = onApp && await page.evaluate(() => Boolean((window as any).__e2eOpenChatById)).catch(() => false)
  if (hooked) {
    await page.evaluate((id) => (window as any).__e2eOpenChatById(id), chatId)
  } else {
    await page.goto(`/?c=${chatId}`, { waitUntil: 'domcontentloaded' })
  }
  await expect.poll(
    () => page.evaluate(() => (window as any).__e2eGetMessageGraphState?.()?.chatId ?? null).catch(() => null),
    { timeout: 60_000 },
  ).toBe(chatId)
  // The composer stays disabled while the chat is opening.
  await waitForChatReady(page)
}

/** The composer is usable (the chat shell is unlocked and models are loaded). */
export async function waitForChatReady(page: Page) {
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  await expect(input).toBeVisible({ timeout: 60_000 })
  await expect(input).toBeEnabled({ timeout: 30_000 })
  await suppressConsoleOverlay(page)
}

export async function suppressConsoleOverlay(page: Page) {
  await page.addStyleTag({
    content: 'nextjs-portal, #__nextjs_error_overlay__ { display: none !important; pointer-events: none !important; }',
  }).catch(() => null)
}

/** The message-graph store as JSON-friendly data (ids, active path, streaming). */
export async function getGraphSnapshot(page: Page): Promise<{
  chatId: string | null
  activeLeafId: string | null
  activePath: string[]
  nodes: Array<{ id: string; parentId: string | null; childIds: string[]; sender: string; content: string; status: string }>
  streaming: boolean
}> {
  return page.evaluate(() => {
    const s = (window as any).__e2eGetMessageGraphState()
    const nodes = [...s.nodes.values()].map((n: any) => ({
      id: n.id,
      parentId: n.parentId ?? null,
      childIds: [...(n.childIds ?? [])],
      sender: n.message?.sender,
      content: n.message?.content ?? '',
      status: n.status,
    }))
    const path: string[] = []
    let cursor = s.activeLeafId
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      path.unshift(cursor)
      cursor = s.nodes.get(cursor)?.parentId ?? null
    }
    return {
      chatId: s.chatId ?? null,
      activeLeafId: s.activeLeafId ?? null,
      activePath: path,
      nodes,
      streaming: Boolean(s.streaming?.active || s.multiModel?.active),
    }
  })
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export function getComposer(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Message', exact: true })
}

export function stopButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Stop generating' })
}

/** No reply is streaming (and the composer accepts input). */
export async function waitForGenerationToSettle(page: Page, timeout = 30_000) {
  await expect(stopButton(page)).toBeHidden({ timeout })
  await expect.poll(async () => (await getGraphSnapshot(page)).streaming, { timeout }).toBe(false)
}

/** Type and send through the composer (returns once the composer took it). */
export async function sendMessage(page: Page, message: string) {
  const input = getComposer(page)
  await expect(input).toBeEnabled({ timeout: 20_000 })
  await input.click()
  await input.fill(message)
  await expect(input).toHaveValue(message)
  await submitMessage(page, input)
}

export async function submitMessage(page: Page, input: Locator) {
  const sendButton = page.getByRole('button', { name: 'Send message' })
  await expect(sendButton).toBeEnabled({ timeout: 10_000 })
  if (await isTouchDevice(page)) await sendButton.click()
  else await input.press('Enter')
  await expect(input).toHaveValue('', { timeout: 10_000 })
}

export async function isTouchDevice(page: Page) {
  return page.evaluate(() => window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0)
}

const isStoreResponseFor = (sender: 'user' | 'assistant') => (response: any) => {
  const request = response.request()
  if (request.method() !== 'POST' || !response.url().includes('/messages/store')) return false
  try {
    return request.postDataJSON()?.sender === sender
  } catch {
    return false
  }
}

/**
 * Send through the composer and wait until both the user message and the
 * reply are stored (`POST /messages/store`) and the stream settled.
 * Returns the stored ids.
 */
export async function sendMessageAndWaitForPersistence(
  page: Page,
  message: string,
  options: { timeoutMs?: number; assistantText?: string | RegExp; waitForAssistantStore?: boolean } = {},
): Promise<{ userMessageId?: string; assistantMessageId?: string }> {
  const timeoutMs = options.timeoutMs ?? 30_000
  await waitForGenerationToSettle(page, timeoutMs)
  const input = getComposer(page)
  await expect(input).toBeEnabled({ timeout: timeoutMs })
  const userStore = page.waitForResponse(isStoreResponseFor('user'), { timeout: timeoutMs })
  const assistantStore = options.waitForAssistantStore === false
    ? Promise.resolve(null)
    : page.waitForResponse(isStoreResponseFor('assistant'), { timeout: timeoutMs })
  await input.click()
  await input.fill(message)
  await expect(input).toHaveValue(message)
  await submitMessage(page, input)
  const [userResponse, assistantResponse] = await Promise.all([userStore, assistantStore])
  const userBody = await userResponse.json().catch(() => ({}))
  const assistantBody = assistantResponse ? await assistantResponse.json().catch(() => ({})) : {}
  await waitForGenerationToSettle(page, timeoutMs)
  const chatMain = getChatMain(page)
  if (userBody?.id) await expect(chatMain.locator(`[data-message-id="${userBody.id}"]`).first()).toBeAttached({ timeout: timeoutMs })
  if (options.assistantText) await expect(chatMain.getByText(options.assistantText).first()).toBeVisible({ timeout: timeoutMs })
  return { userMessageId: userBody?.id, assistantMessageId: assistantBody?.id }
}

/** Regenerate a message from the list view and wait for the new reply to be stored. */
export async function rerollAndWait(page: Page, messageId: string, options: { timeoutMs?: number } = {}): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const stored = page.waitForResponse(isStoreResponseFor('assistant'), { timeout: timeoutMs })
  await clickMessageAction(page, messageId, /^(Regenerate response|Generate response)$/)
  const body = await (await stored).json().catch(() => ({}))
  await waitForGenerationToSettle(page, timeoutMs)
  return body?.id
}

/** Wait for the next assistant store (e.g. after a reroll started some other way). */
export function waitForAssistantStore(page: Page, timeoutMs = 30_000) {
  return page.waitForResponse(isStoreResponseFor('assistant'), { timeout: timeoutMs }).then((r) => r.json().catch(() => ({})))
}

// ---------------------------------------------------------------------------
// Views and DOM
// ---------------------------------------------------------------------------

/** The open chat's column (header, view, composer). */
export function getChatMain(page: Page): Locator {
  return page.getByTestId('chat-main')
}

/** The list view's scroller. */
export function getMessageList(page: Page): Locator {
  return page.getByTestId('chat-message-list')
}

export function messageRow(page: Page, messageId: string): Locator {
  return getMessageList(page).locator(`[data-message-id="${messageId}"]`)
}

export function getMockAssistantResponseContainers(chatMain: Locator) {
  return chatMain.locator('[data-message-id][data-sender="assistant"]').filter({ hasText: /TEST_RESPONSE_\d+/ })
}

export async function waitForAssistantResponse(chatMain: Locator, expectedCount: number) {
  await expect.poll(() => getMockAssistantResponseContainers(chatMain).count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(expectedCount)
}

export async function getMessageContainer(chatMain: Locator, text: string | RegExp): Promise<Locator> {
  const locator = chatMain.locator('[data-message-id]').filter({ has: chatMain.page().getByText(text, { exact: typeof text === 'string' }) }).last()
  await expect(locator).toBeVisible({ timeout: 20_000 })
  return locator
}

export async function getMessageId(container: Locator): Promise<string> {
  let id = ''
  await expect.poll(async () => {
    id = (await container.getAttribute('data-message-id')) ?? ''
    return id
  }, { timeout: 20_000 }).not.toBe('')
  return id
}

/** Hover a list-view row and click one of its action buttons. */
export async function clickMessageAction(page: Page, messageId: string, label: string | RegExp) {
  const row = messageRow(page, messageId)
  await row.scrollIntoViewIfNeeded()
  await row.hover()
  const button = row.getByTestId('message-actions').getByRole('button', { name: label })
  await expect(button).toBeVisible({ timeout: 10_000 })
  await expect(button).toBeEnabled({ timeout: 10_000 })
  await button.click()
}

/** Open a list-view row's "More actions" menu and pick an item. */
export async function clickMessageMenuItem(page: Page, messageId: string, item: string | RegExp) {
  await clickMessageAction(page, messageId, 'More actions')
  const menuItem = messageRow(page, messageId).getByRole('menuitem', { name: item })
  await expect(menuItem).toBeVisible()
  await menuItem.click()
}

/** The `n / total` label of a row's version navigator ('' when there is none). */
export async function branchLabel(page: Page, messageId: string): Promise<string> {
  const nav = messageRow(page, messageId).getByTestId('branch-navigator')
  if (!(await nav.count())) return ''
  return ((await nav.locator('span').first().textContent()) ?? '').trim()
}

export async function switchView(page: Page, view: 'list' | 'flow' | 'tree') {
  const label = { list: 'List view', flow: 'Flow view', tree: 'Tree view' }[view]
  const toggle = page.getByRole('group', { name: 'View' }).getByRole('button', { name: label })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  if (view === 'flow') await expect(page.getByTestId('flow-view')).toBeVisible()
  if (view === 'tree') {
    await expect(page.getByTestId('tree-view')).toBeVisible()
    await expect(page.getByTestId('tree-view').getByText('Loading the message tree…')).toBeHidden({ timeout: 20_000 })
  }
}

export const switchToFlowView = (page: Page) => switchView(page, 'flow')
export const switchToTreeView = (page: Page) => switchView(page, 'tree')
export const switchToDefaultView = (page: Page) => switchView(page, 'list')

/** Confirm the app's dialog (`Delete`, `OK`, ...). */
export async function confirmDialog(page: Page, buttonName: string | RegExp = /^(Delete|OK|Continue)$/) {
  const dialog = page.getByTestId('app-dialog')
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: buttonName }).click()
}

/** Pick a choice in the app's choice dialog. */
export async function chooseDialogOption(page: Page, label: string | RegExp) {
  const dialog = page.getByTestId('app-dialog')
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: label }).click()
}

/**
 * Delete a message from the list view (More actions → Delete message),
 * answering the confirm and, on the active path with replies after it, the
 * cascade choice.
 */
export async function deleteMessageViaUI(page: Page, messageId: string, options: { cascade?: boolean } = {}) {
  const deleted = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().includes(`/messages/${messageId}`),
    { timeout: 20_000 },
  )
  await clickMessageMenuItem(page, messageId, 'Delete message')
  await confirmDialog(page, 'Delete')
  const dialog = page.getByTestId('app-dialog')
  if (await dialog.getByText('What would you like to delete?').isVisible({ timeout: 1500 }).catch(() => false)) {
    await chooseDialogOption(page, options.cascade ? 'This message and everything after it' : 'Only this message')
  }
  const response = await deleted
  expect(response.ok(), `delete message: HTTP ${response.status()}`).toBe(true)
}

// ---------------------------------------------------------------------------
// API sends (context pipeline checks)
// ---------------------------------------------------------------------------

export interface ApiSendResult {
  status: number
  frames: Array<Record<string, any>>
  /** `context_stats` from the `start` frame. */
  contextStats: Record<string, any> | undefined
  fullResponse: string | undefined
  error: Record<string, any> | undefined
}

/**
 * `POST /messages/send` from the test runner in test mode, read to the end.
 * The context stats arrive in the stream's `start` frame. Nothing is stored
 * except the chat's `last_context_stats`.
 */
export async function sendViaApi(page: Page, token: string, payload: Record<string, unknown>): Promise<ApiSendResult> {
  const res = await page.request.post(`${API_URL}/messages/send`, {
    headers: authHeaders(token),
    data: { message: 'test', message_history: [], model: DEFAULT_MODEL, ...payload },
    timeout: 60_000,
  })
  const text = await res.text()
  const frames: Array<Record<string, any>> = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    try { frames.push(JSON.parse(line.slice(6))) } catch { /* keepalive or partial */ }
  }
  return {
    status: res.status(),
    frames,
    contextStats: frames.find((f) => f.type === 'start')?.context_stats,
    fullResponse: frames.find((f) => f.type === 'done')?.full_response,
    error: frames.find((f) => f.type === 'error'),
  }
}

/** Context stats of an API send, asserting the stream started. */
export async function sendForContextStats(page: Page, token: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await sendViaApi(page, token, payload)
  expect(result.status, `send failed: ${JSON.stringify(result.frames).slice(0, 400)}`).toBe(200)
  expect(result.error, `send errored: ${JSON.stringify(result.error)}`).toBeUndefined()
  expect(result.contextStats, 'start frame carries context_stats').toBeTruthy()
  return result.contextStats!
}
