import { test, expect } from './fixtures'
import { uniqueSuffix, waitForChatReady } from './helpers'

/**
 * PIN setup guidance: a short PIN gets a clear warning (it can be guessed
 * quickly by anyone who obtains the encrypted data) and a recommendation of
 * 8+ characters or a passphrase, but it is never blocked: the PIN's length
 * is the user's choice. Then unlocking with that PIN works.
 */

test.use({ storageState: { cookies: [], origins: [] } })

test('a short PIN is warned about, not blocked, and unlocks the account', async ({ page }) => {
  await page.goto('/signin/')
  const form = page.getByRole('form', { name: 'Test-mode sign-in' })
  await form.getByLabel('Fake Chutes username').fill(`e2e-pin-${uniqueSuffix()}`.slice(0, 60))
  await form.getByRole('button', { name: 'Test-mode sign-in' }).click()
  await page.waitForURL(/\/setup-pin/)

  const strength = page.getByTestId('pin-strength')
  await expect(strength).toContainText('8 or more characters, or a passphrase')

  const pin = page.getByLabel(/^PIN/)
  await pin.fill('correct horse battery staple')
  await expect(page.getByTestId('pin-strength-label')).toHaveText('Strong')
  await expect(page.getByTestId('pin-warning')).toHaveCount(0)

  await pin.fill('4821')
  await expect(page.getByTestId('pin-strength-label')).toHaveText('Weak')
  await expect(page.getByTestId('pin-warning')).toContainText('A 4-digit PIN has only 10,000 possibilities')
  await expect(page.getByTestId('pin-warning')).toContainText('8 or more characters, or a passphrase')

  await page.getByLabel('Confirm PIN').fill('4821')
  const setPin = page.getByRole('button', { name: 'Set PIN' })
  await expect(setPin).toBeEnabled()
  await setPin.click()
  await page.waitForURL((url) => url.pathname === '/')
  await waitForChatReady(page)

  // The PIN-derived key is never stored: only the non-extractable data key, in IndexedDB.
  expect(await page.evaluate(() => Object.keys(localStorage).some((k) => /session_key/.test(k)))).toBe(false)
  expect(await page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('chutes-chat-keys')
    req.onsuccess = () => {
      const tx = req.result.transaction('dek', 'readonly')
      const all = tx.objectStore('dek').getAll()
      all.onsuccess = () => resolve(all.result.map((r: { dek: CryptoKey }) => r.dek.extractable))
    }
  }))).toEqual([false])

  // Forget this browser's key: the account locks, and the short PIN unlocks it.
  await page.evaluate(() => new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('chutes-chat-keys')
    req.onsuccess = req.onerror = req.onblocked = () => resolve()
  }))
  await page.reload()
  await page.waitForURL(/\/unlock/)
  await page.getByLabel('Encryption PIN').fill('4821')
  await page.getByRole('button', { name: 'Unlock' }).click()
  await page.waitForURL((url) => url.pathname === '/')
  await waitForChatReady(page)
})
