import { test, expect, type Page } from './fixtures'
import {
  API_URL,
  BASE_URL,
  SESSION_COOKIE,
  TEST_MODE_HEADER,
  authHeaders,
  createChat,
  getAccessToken,
  getMessageList,
  installSlowSendStream,
  listChats,
  newSignedInPage,
  openChatById,
  sendMessage,
  sendMessageAndWaitForPersistence,
  signInWithTestLoginAndSetPin,
  stopButton,
  uniqueSuffix,
  waitForChatReady,
} from './helpers'
import { settingsPanel } from './chat-test-utils'

/**
 * "Delete chat account", end to end against the backend's `POST /api/chat/account/delete`.
 *
 * - From the settings panel: the dialog says what is deleted and what stays; confirming stops a reply that is still
 *   generating, takes the (test-mode) step-up, deletes the account, clears this browser and shows the account-deleted
 *   page. Signing in again with the same Chutes account is a new, empty chat account.
 * - From the unlock page: a locked account is deleted without its PIN.
 * - From the callback page, as the browser arrives back from Chutes: the deletion this browser started runs; a link
 *   to that page deletes nothing.
 * - The server refuses a delete without the step-up.
 *
 * Each test signs in an account of its own: deleting ends every session of the account.
 */

const DELETED_HEADING = 'Your chat account was deleted.'

async function storedKeyCount(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve) => {
    const req = indexedDB.open('chutes-chat-keys')
    req.onupgradeneeded = () => req.result.createObjectStore('dek')
    req.onsuccess = () => {
      const all = req.result.transaction('dek', 'readonly').objectStore('dek').getAllKeys()
      all.onsuccess = () => {
        resolve(all.result.length)
        req.result.close()
      }
    }
    req.onerror = () => resolve(0)
  }))
}

async function signedIn(page: Page): Promise<boolean> {
  const res = await page.request.get(`${API_URL}/session`, { headers: { [TEST_MODE_HEADER]: 'true' } })
  return (await res.json()).signed_in === true
}

/** The order of the cancels, the step-up and the delete, as the page sends them. */
function watchDeletion(page: Page): string[] {
  const order: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/chat/messages/cancel')) order.push('cancel')
    if (r.url().includes('/api/chat/test/step-up')) order.push(`step-up:${r.postDataJSON()?.purpose}`)
    if (r.url().includes('/api/chat/account/delete')) order.push('delete')
  })
  return order
}

/** Mark that this browser started a step-up for the deletion, as the page does before it leaves for Chutes. */
async function rememberDeletionStepUp(page: Page) {
  await page.evaluate(() => {
    localStorage.setItem('chutes_chat_step_up_purpose', JSON.stringify({ purpose: 'account_delete', expires: Date.now() + 60_000 }))
  })
}

async function expectDeletedPage(page: Page) {
  await page.waitForURL(/\/account-deleted\/$/, { timeout: 30_000 })
  await expect(page.getByRole('heading', { name: DELETED_HEADING })).toBeVisible()
  await expect(page.getByText('Your Chutes account and balance are not affected.')).toBeVisible()
  await expect(page.getByTestId('account-deleted-sign-in')).toHaveAttribute('href', '/signin/')
}

test('deleting from settings stops a running reply, deletes the account, and a new sign-in is empty', async ({ browser }) => {
  test.setTimeout(180_000)
  const { page, username, close } = await newSignedInPage(browser, 'e2e-delete')
  try {
    const suffix = uniqueSuffix()
    const token = await getAccessToken(page)

    // The server refuses a delete that no step-up backs, and nothing changes.
    const refused = await page.request.post(`${API_URL}/account/delete`, { headers: authHeaders(token), data: { confirm: true } })
    expect(refused.status()).toBe(403)
    expect((await refused.json()).detail.error).toBe('step_up_required')
    expect(await signedIn(page)).toBe(true)

    // A chat with a stored exchange, a favourite model, and a reply still generating.
    await installSlowSendStream(page, { chunks: 200, intervalMs: 150 })
    const chat = await createChat(page, token)
    const saved = await page.request.put(`${API_URL}/users/me/settings`, { headers: authHeaders(token), data: { favorite_models: ['Mock/Alt-1'] } })
    expect(saved.ok()).toBe(true)
    await page.goto(`/?c=${chat.id}`)
    await openChatById(page, chat.id)
    await sendMessageAndWaitForPersistence(page, `Keep nothing ${suffix}`, { timeoutMs: 60_000 })
    expect((await listChats(page, token)).length).toBe(1)
    await sendMessage(page, `Still running ${suffix}`)
    await expect(stopButton(page)).toBeVisible()
    await expect(getMessageList(page).getByText(/SLOW_STREAM_2 part 2\./)).toBeVisible({ timeout: 15_000 })
    const abortsBefore = await page.evaluate(() => (window as any).__e2eSlowSendAborts as number)

    // The action is at the bottom of the settings panel, on every tab.
    await page.getByRole('button', { name: 'Chat settings' }).click()
    const panel = settingsPanel(page)
    for (const tab of ['Appearance', 'AI']) {
      await panel.getByRole('tab', { name: tab, exact: true }).click()
      await expect(panel.getByTestId('settings-account').getByRole('button', { name: 'Delete chat account' })).toBeVisible()
    }
    await panel.getByTestId('delete-account').click()
    const dialog = page.getByTestId('delete-account-dialog')
    await expect(dialog.getByRole('heading', { name: 'Delete chat account' })).toBeVisible()
    await expect(dialog.getByText('This deletes your chats, files, shared links, settings and PIN. It cannot be undone.')).toBeVisible()
    await expect(dialog.getByText('Your Chutes account and balance are not affected.')).toBeVisible()

    // Cancel changes nothing: the reply is still generating.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect(stopButton(page)).toBeVisible()
    expect(await signedIn(page)).toBe(true)

    const order = watchDeletion(page)
    const deleted = page.waitForResponse((r) => r.url().includes('/api/chat/account/delete'))
    await panel.getByTestId('delete-account').click()
    await dialog.getByTestId('delete-account-confirm').click()
    const answer = await deleted
    expect(answer.status()).toBe(200)
    const body = await answer.json()
    expect(body).toMatchObject({ success: true, deleted_chats: 1, storage_delete_failed_count: 0 })
    expect(body.deleted_messages).toBeGreaterThanOrEqual(2)
    // The reply that was generating was cancelled on the server first, then the step-up, then the delete.
    expect(order[0]).toBe('cancel')
    expect(order.filter((step) => step !== 'cancel')).toEqual(['step-up:account_delete', 'delete'])
    expect(order.lastIndexOf('cancel')).toBeLessThan(order.indexOf('step-up:account_delete'))
    // Nothing carries the step-up in the request: it is the session's, on the server.
    expect(answer.request().headers()['x-csrf-token']).toBeTruthy()
    // The answer itself ends the session in this browser: the cookie expired, the origin's storage dropped.
    expect(await answer.headerValue('clear-site-data')).toContain('"storage"')
    expect(await answer.headerValue('set-cookie')).toContain(`${SESSION_COOKIE}=`)

    await expectDeletedPage(page)
    // The reply's stream was stopped in the page too.
    expect(await page.evaluate(() => (window as any).__e2eSlowSendAborts as number)).toBe(abortsBefore + 1)

    // This browser kept nothing of the account, and the session is over.
    await expect.poll(() => storedKeyCount(page)).toBe(0)
    const local = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)))
    expect(local).not.toContain('chutes_chat_user')
    expect(local).not.toContain(suffix)
    expect((await page.context().cookies()).some((cookie) => cookie.name === SESSION_COOKIE)).toBe(false)
    expect(await signedIn(page)).toBe(false)

    // A reload has nothing to say about an account: it is the sign-in page.
    await page.reload()
    await page.waitForURL(/\/signin\/$/, { timeout: 30_000 })

    // The same Chutes account signs in again: a new chat account, which sets a PIN and has nothing in it.
    await signInWithTestLoginAndSetPin(page, username)
    const freshToken = await getAccessToken(page)
    expect(await listChats(page, freshToken)).toEqual([])
    const files = await page.request.get(`${API_URL}/files`, { headers: authHeaders(freshToken) })
    expect((await files.json()).files).toEqual([])
    const shares = await page.request.get(`${API_URL}/shares`, { headers: authHeaders(freshToken) })
    expect((await shares.json()).shares).toEqual([])
    const settings = await page.request.get(`${API_URL}/users/me/settings`, { headers: authHeaders(freshToken) })
    expect((await settings.json()).favorite_models ?? []).toEqual([])
    await expect(page.getByText(`Keep nothing ${suffix}`)).toHaveCount(0)
    // The new account works: it stores a new exchange.
    const next = await createChat(page, freshToken)
    await openChatById(page, next.id)
    expect((await listChats(page, freshToken)).map((c) => c.id)).toEqual([next.id])
  } finally {
    await close()
  }
})

test('the sign-in link on the account-deleted page leads to a new sign-in', async ({ browser }) => {
  test.setTimeout(120_000)
  const { page, close } = await newSignedInPage(browser, 'e2e-delete-link')
  try {
    await page.getByRole('button', { name: 'Chat settings' }).click()
    await settingsPanel(page).getByTestId('delete-account').click()
    await page.getByTestId('delete-account-confirm').click()
    await expectDeletedPage(page)
    await page.getByTestId('account-deleted-sign-in').click()
    await page.waitForURL(/\/signin\/$/)
    await expect(page.getByRole('button', { name: /Sign in with Chutes/ })).toBeVisible()
    await expect(page.getByRole('heading', { name: DELETED_HEADING })).toHaveCount(0)
  } finally {
    await close()
  }
})

test('a locked account is deleted from the unlock page, without its PIN', async ({ browser }) => {
  test.setTimeout(120_000)
  const { page, close } = await newSignedInPage(browser, 'e2e-delete-locked')
  try {
    // Forget this browser's key so the account is locked.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('chutes-chat-keys')
      req.onsuccess = req.onerror = req.onblocked = () => resolve()
    }))
    await page.reload()
    await page.waitForURL(/\/unlock/)
    await expect(page.getByRole('button', { name: 'Forgot PIN?' })).toBeVisible()

    const order = watchDeletion(page)
    const pinReads: string[] = []
    page.on('request', (r) => { if (r.url().includes('/encryption-pin/')) pinReads.push(r.url()) })
    await page.getByRole('button', { name: 'Delete chat account' }).click()
    const dialog = page.getByTestId('delete-account-dialog')
    await expect(dialog.getByText('Your Chutes account and balance are not affected.')).toBeVisible()
    await dialog.getByTestId('delete-account-confirm').click()

    await expectDeletedPage(page)
    expect(order).toEqual(['step-up:account_delete', 'delete'])
    expect(pinReads).toEqual([])
    expect(await signedIn(page)).toBe(false)
  } finally {
    await close()
  }
})

test('back from Chutes, the callback page deletes the account this browser asked to delete', async ({ browser }) => {
  test.setTimeout(120_000)
  // Outside test mode the page leaves for Chutes, and the deletion runs on the callback page. Here the session gets
  // its step-up from the test route, and the browser arrives as Chutes would send it back.
  const { page, close } = await newSignedInPage(browser, 'e2e-delete-callback')
  try {
    const token = await getAccessToken(page)
    await createChat(page, token)
    const stepUp = await page.request.post(`${API_URL}/test/step-up`, { headers: authHeaders(token), data: { purpose: 'account_delete' } })
    expect(stepUp.ok()).toBe(true)
    await rememberDeletionStepUp(page)

    const order = watchDeletion(page)
    const deleted = page.waitForResponse((r) => r.url().includes('/api/chat/account/delete'))
    await page.goto('/auth/callback/?step_up=account_delete')
    const answer = await deleted
    expect(answer.status()).toBe(200)
    expect((await answer.json()).deleted_chats).toBe(1)
    await expectDeletedPage(page)
    expect(order).toEqual(['delete'])
    await expect.poll(() => storedKeyCount(page)).toBe(0)
    expect(await signedIn(page)).toBe(false)
  } finally {
    await close()
  }
})

test('a link to the callback page deletes nothing', async ({ browser }) => {
  test.setTimeout(120_000)
  const { page, close } = await newSignedInPage(browser, 'e2e-delete-return')
  try {
    const order = watchDeletion(page)

    // This browser started no deletion: the page asks the server for nothing.
    await page.goto('/auth/callback/?step_up=account_delete')
    await expect(page.getByText(/nothing to confirm/)).toBeVisible()
    expect(order).toEqual([])

    // It started one, but Chutes never confirmed it (no step-up on the server): refused, and the account stays.
    await rememberDeletionStepUp(page)
    const refused = page.waitForResponse((r) => r.url().includes('/api/chat/account/delete'))
    await page.goto('/auth/callback/?step_up=account_delete')
    expect((await refused).status()).toBe(403)
    await expect(page.getByRole('heading', { name: 'Your chat account was not deleted' })).toBeVisible()
    expect(await signedIn(page)).toBe(true)
    await page.getByRole('link', { name: 'Back to Chutes Chat' }).click()
    await waitForChatReady(page)
  } finally {
    await close()
  }
})

test('the account-deleted page says nothing to a browser that deleted no account', async ({ page, browser }) => {
  // Signed in (the shared account): back to the chat.
  await page.goto('/account-deleted/')
  await page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 })
  await waitForChatReady(page)
  await expect(page.getByRole('heading', { name: DELETED_HEADING })).toHaveCount(0)

  // Signed out: the sign-in page.
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  try {
    const visitor = await context.newPage()
    await visitor.goto('/account-deleted/')
    await visitor.waitForURL(/\/signin\/$/, { timeout: 30_000 })
    await expect(visitor.getByRole('heading', { name: DELETED_HEADING })).toHaveCount(0)
  } finally {
    await context.close()
  }
})
