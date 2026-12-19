import { request, test as base } from '@playwright/test'
import { API_URL, E2E_PIN, SESSION_COOKIE } from './helpers'

export * from '@playwright/test'

/**
 * Every spec's `test`. The unlocked data key lives in this
 * browser's IndexedDB as a non-extractable CryptoKey, which a saved storage
 * state can't carry (and the PIN-derived key is never stored). So a context
 * that starts from the signed-in storage state (auth.setup.ts) is
 * locked: this fixture unlocks it with the e2e PIN once, before the test,
 * and leaves the page on about:blank. Contexts that start signed out are
 * left alone.
 */
export const test = base.extend<{ autoUnlock: void }, { secBackend: boolean }>({
  secBackend: [async ({}, use) => {
    await use(await hasSecurityBackend())
  }, { scope: 'worker' }],
  autoUnlock: [async ({ page, secBackend }, use, testInfo) => {
    // Everything but the signed-out CSP spec writes enc_version 3, sets
    // pin_kdf or steps up: the backend must have the chat routes.
    test.skip(testInfo.project.name !== 'public' && !secBackend, SEC_BACKEND_REASON)
    const state = await page.context().storageState()
    const signedIn = state.cookies.some((cookie) => cookie.name === SESSION_COOKIE)
    if (signedIn) await unlockWithPin(page)
    await use()
  }, { auto: true }],
})

export const SEC_BACKEND_REASON =
  'Needs the chat routes of the site API (enc_version 3, pin_kdf, step-up, /messages/batch/reencrypt): ' +
  'run with E2E_BACKEND_DIR=<chutes-website-api checkout with app/chat>'

/**
 * Whether the e2e backend has the chat routes: the reencrypt route answers
 * an unauthenticated POST with 401/403/422; a backend without it answers
 * 404/405.
 */
export async function hasSecurityBackend(): Promise<boolean> {
  const context = await request.newContext()
  try {
    const res = await context.post(`${API_URL}/messages/batch/reencrypt`, { data: {} })
    return res.status() !== 404 && res.status() !== 405
  } finally {
    await context.dispose()
  }
}

/** Unlock a signed-in, locked page with the e2e PIN (no-op when it is already unlocked). */
export async function unlockWithPin(page: import('@playwright/test').Page, pin = E2E_PIN): Promise<void> {
  await page.goto('/unlock/')
  const field = page.getByLabel('Encryption PIN')
  await page.waitForFunction(
    () => location.pathname !== '/unlock/' || Boolean(document.querySelector('#unlock-pin')),
    undefined,
    { timeout: 60_000 },
  )
  if (new URL(page.url()).pathname === '/unlock/') {
    await field.fill(pin)
    await page.getByRole('button', { name: 'Unlock' }).click()
    await page.waitForURL((url) => url.pathname !== '/unlock/', { timeout: 30_000 })
  }
  await page.goto('about:blank')
}
