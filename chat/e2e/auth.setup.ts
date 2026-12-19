import { test as setup } from '@playwright/test'
import { SEC_BACKEND_REASON, hasSecurityBackend } from './fixtures'
import { E2E_USERNAME, E2E_PIN, STORAGE_STATE, signInWithTestLoginAndSetPin } from './helpers'

/**
 * Signs the shared e2e account in through the test-mode sign-in, sets its
 * PIN (which enrolls the data key) and saves the storage state: the session
 * cookie.
 * The unlocked data key is a non-extractable CryptoKey in IndexedDB
 * that a storage state can't carry, so fixtures.ts unlocks each
 * spec's context with the PIN first. The backend database is fresh per
 * run, so this is always the account's first sign-in.
 */
setup('sign in with the test-mode sign-in and set a PIN', async ({ page }) => {
  setup.setTimeout(180_000)
  setup.skip(!(await hasSecurityBackend()), SEC_BACKEND_REASON)
  await signInWithTestLoginAndSetPin(page, E2E_USERNAME, E2E_PIN)
  await page.context().storageState({ path: STORAGE_STATE })
})
