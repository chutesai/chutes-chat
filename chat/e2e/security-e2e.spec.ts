import { test, expect, type Page } from './fixtures'
import {
  API_URL,
  BASE_URL,
  TEST_MODE_HEADER,
  authHeaders,
  createChat,
  enableTestModeHeaders,
  getAccessToken,
  getComposer,
  newSignedInPage,
  openChatById,
  sendMessageAndWaitForPersistence,
  uniqueSuffix,
  waitForChatReady,
} from './helpers'

/**
 * Key storage, sign-out and PIN reset in the browser, end to end, against the
 * site API's chat routes (E2E_BACKEND_DIR).
 *
 * - The data key is a non-extractable CryptoKey in IndexedDB; no PIN key in
 *   web storage; a share page doesn't load the key until "Continue".
 * - Signing out in one tab signs out the other and leaves no key, draft or
 *   search index behind.
 * - "Forgot PIN?" runs the (test-mode) step-up before the reset; the
 *   step-up is the session's on the server, which the reset spends. A real
 *   step-up starts only from a CSRF-checked POST, never from a link.
 */

async function storedKeys(page: Page): Promise<boolean[]> {
  return page.evaluate(() => new Promise<boolean[]>((resolve) => {
    const req = indexedDB.open('chutes-chat-keys')
    req.onupgradeneeded = () => req.result.createObjectStore('dek')
    req.onsuccess = () => {
      const all = req.result.transaction('dek', 'readonly').objectStore('dek').getAll()
      all.onsuccess = () => {
        resolve((all.result as Array<{ dek: CryptoKey }>).map((r) => r.dek.extractable))
        req.result.close()
      }
    }
    req.onerror = () => resolve([])
  }))
}

test('the unlocked key is stored non-extractable, and no PIN key is stored at all', async ({ page }) => {
  await page.goto('/')
  await waitForChatReady(page)
  expect(await storedKeys(page)).toEqual([false])
  const local = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)))
  expect(local).not.toContain('chutes_chat_session_key')
})

test('signing out in one tab signs out the other, leaving no key, draft or search index behind', async ({ browser }) => {
  test.setTimeout(120_000)
  // An account of its own: signing out revokes the session, and the shared
  // e2e account's session is in use by every other spec.
  const { page, close } = await newSignedInPage(browser, 'e2e-signout')
  try {
    const suffix = uniqueSuffix()
    await enableTestModeHeaders(page)
    const token = await getAccessToken(page)
    const chat = await createChat(page, token)
    await openChatById(page, chat.id)
    await sendMessageAndWaitForPersistence(page, `Signout ${suffix}`)
    await getComposer(page).fill(`Unsent draft ${suffix}`)
    await expect.poll(() => page.evaluate((s) => JSON.stringify(Object.entries(localStorage)).includes(s), `Unsent draft ${suffix}`)).toBe(true)

    const other = await page.context().newPage()
    await other.goto('/')
    await waitForChatReady(other)

    await page.getByRole('button', { name: 'Sign out' }).click()
    await page.waitForURL(/\/signin/, { timeout: 30_000 })
    // The other tab follows without a reload.
    await other.waitForURL(/\/signin/, { timeout: 30_000 })

    await expect.poll(() => storedKeys(page)).toEqual([])
    const local = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)))
    expect(local).not.toContain(`Unsent draft ${suffix}`)
    expect(local).not.toContain('chutes_chat_access_token')
    const searchKeys = await page.evaluate(() => new Promise<number>((resolve) => {
      const req = indexedDB.open('chutes-chat')
      req.onupgradeneeded = () => req.result.createObjectStore('kv')
      req.onsuccess = () => {
        const keys = req.result.transaction('kv', 'readonly').objectStore('kv').getAllKeys()
        keys.onsuccess = () => {
          resolve((keys.result as string[]).filter((k) => String(k).startsWith('chutes-chat:index:')).length)
          req.result.close()
        }
      }
      req.onerror = () => resolve(0)
    }))
    expect(searchKeys).toBe(0)
    await other.close()
  } finally {
    await close()
  }
})

test('a share page keeps the stored key unloaded until "Continue in your account"', async ({ page }) => {
  test.setTimeout(120_000)
  const suffix = uniqueSuffix()
  await enableTestModeHeaders(page)
  const token = await getAccessToken(page)
  const chat = await createChat(page, token)
  await openChatById(page, chat.id)
  await sendMessageAndWaitForPersistence(page, `Standby ${suffix}`)
  await page.getByRole('button', { name: 'Chat actions' }).click()
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  const dialog = page.getByTestId('share-dialog')
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const field = dialog.getByLabel('Share link')
  await expect(field).toHaveValue(/\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/, { timeout: 30_000 })
  const link = await field.inputValue()

  // Same browser (the key is stored): open the link in a new tab.
  const viewer = await page.context().newPage()
  const keyReads: string[] = []
  viewer.on('request', (r) => { if (/\/api\/chat\/encryption\/dek$/.test(r.url())) keyReads.push(r.url()) })
  await viewer.goto(link)
  await expect(viewer.getByTestId('shared-conversation')).toContainText(`Standby ${suffix}`, { timeout: 60_000 })
  await expect(viewer.getByRole('button', { name: /Continue in your account/ })).toBeEnabled()
  expect(keyReads, 'reading a share never loads the data key').toEqual([])

  await viewer.getByRole('button', { name: /Continue in your account/ }).click()
  await viewer.waitForURL(/\/\?c=/, { timeout: 60_000 })
  expect(keyReads.length).toBeGreaterThan(0)
  await viewer.close()
})

test('"Forgot PIN?" confirms with a step-up before erasing, and the reset spends it', async ({ browser }) => {
  test.setTimeout(120_000)
  const { page, close } = await newSignedInPage(browser, 'e2e-stepup')
  try {
    // Forget this browser's key so the account is locked.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('chutes-chat-keys')
      req.onsuccess = req.onerror = req.onblocked = () => resolve()
    }))
    await page.reload()
    await page.waitForURL(/\/unlock/)

    const order: string[] = []
    let resetHeaders: Record<string, string> = {}
    page.on('request', (r) => {
      if (r.url().includes('/api/chat/test/step-up')) order.push('step-up')
      if (r.url().includes('/api/chat/encryption-pin/reset')) {
        order.push('reset')
        resetHeaders = r.headers()
      }
    })
    page.once('dialog', (dialog) => void dialog.accept())
    const reset = page.waitForResponse((r) => r.url().includes('/api/chat/encryption-pin/reset'))
    await page.getByRole('button', { name: 'Forgot PIN?' }).click()
    expect((await reset).ok()).toBe(true)
    expect(order).toEqual(['step-up', 'reset'])
    // The step-up is the session's, on the server: nothing carries it in the request.
    expect(resetHeaders['x-step-up-token']).toBeUndefined()
    expect(resetHeaders['x-csrf-token']).toBeTruthy()
    // This browser keeps its session and sets a new PIN.
    await page.waitForURL(/\/setup-pin/)
    await expect(page.getByText(/Your PIN was reset/)).toBeVisible()
  } finally {
    await close()
  }
})

test('a reset without a step-up is refused by the server', async ({ page }) => {
  const token = await getAccessToken(page)
  const res = await page.request.post(`${API_URL}/encryption-pin/reset`, {
    headers: authHeaders(token),
    data: { confirm: true },
  })
  expect(res.status()).toBe(403)
})

test('a step-up starts only from a CSRF-checked POST, never from a link', async ({ page }) => {
  // Without the session's CSRF token (what a cross-site form could send): refused.
  const forged = await page.request.post(`${API_URL}/step-up/start`, {
    headers: { Origin: BASE_URL, [TEST_MODE_HEADER]: 'true' },
    data: { purpose: 'pin_reset' },
  })
  expect(forged.status()).toBe(403)
  // A GET link never sends the browser on to the IdP.
  const link = await page.request.get(`${BASE_URL}/api/auth/oauth/start?intent=step_up&purpose=pin_reset`, { maxRedirects: 0 })
  expect(link.headers()['location'] ?? '').not.toMatch(/^https:\/\/api\.chutes\.ai\//)
})
