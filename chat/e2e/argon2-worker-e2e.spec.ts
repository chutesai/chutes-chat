import { test, expect, type Page } from './fixtures'
import { E2E_PIN, waitForChatReady } from './helpers'

/**
 * Unlocking derives the PIN key with Argon2id in a dedicated worker
 * (lib/argon2.ts): the unlock works under the page CSP with no enforced
 * violation, a worker runs the derivation, and the page keeps painting
 * while it does (animation frames keep firing; on the main thread the
 * derivation is one long task with no frame in it).
 */

interface WorkerLog { created: number; terminated: number | null; url: string }

async function instrument(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    const violations: unknown[] = []
    w.__cspViolations = violations
    document.addEventListener('securitypolicyviolation', (e) => {
      violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI, disposition: e.disposition, sample: e.sample })
    })
    const workers: WorkerLog[] = []
    w.__workers = workers
    // A plain constructor wrapper (no class fields: this function runs untranspiled in the page).
    const Native = window.Worker
    const Wrapped = function (this: unknown, url: string | URL, options?: WorkerOptions) {
      const worker = new Native(url, options)
      const log: WorkerLog = { created: performance.now(), terminated: null, url: String(url) }
      workers.push(log)
      const terminate = worker.terminate.bind(worker)
      worker.terminate = () => {
        log.terminated = performance.now()
        terminate()
      }
      return worker
    } as unknown as typeof Worker
    Wrapped.prototype = Native.prototype
    window.Worker = Wrapped
    const frames: number[] = []
    w.__frames = frames
    const tick = (t: number) => {
      frames.push(t)
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

test('unlock derives the PIN key in a worker without blocking the page or violating the CSP', async ({ page }) => {
  await instrument(page)
  await page.goto('/')
  await waitForChatReady(page)
  // Forget this browser's data key: the account locks.
  await page.evaluate(() => new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('chutes-chat-keys')
    req.onsuccess = req.onerror = req.onblocked = () => resolve()
  }))
  await page.reload()
  await page.waitForURL(/\/unlock/)
  await page.getByLabel('Encryption PIN').fill(E2E_PIN)
  await page.getByRole('button', { name: 'Unlock' }).click()
  await expect(page.getByRole('button', { name: /Unlocking/ })).toBeVisible()
  await expect(page.getByTestId('unlock-progress')).toBeVisible()

  // The worker ran the derivation and was terminated afterwards.
  await expect.poll(() => page.evaluate(() => {
    const logs = (window as unknown as { __workers: WorkerLog[] }).__workers
    return logs.length > 0 && logs.every((log) => log.terminated !== null)
  }), { timeout: 30_000 }).toBe(true)
  const { workers, frames } = await page.evaluate(() => ({
    workers: (window as unknown as { __workers: WorkerLog[] }).__workers,
    frames: (window as unknown as { __frames: number[] }).__frames,
  }))
  expect(workers).toHaveLength(1)
  const [{ created, terminated }] = workers
  const inside = frames.filter((t) => t >= created && t <= terminated!)
  let maxGap = 0
  for (let i = 1; i < inside.length; i += 1) maxGap = Math.max(maxGap, inside[i] - inside[i - 1])
  testInfoNote(`derivation ${Math.round(terminated! - created)} ms, ${inside.length} frames, longest frame gap ${Math.round(maxGap)} ms`)
  expect(inside.length, 'animation frames keep firing while the worker derives').toBeGreaterThanOrEqual(2)
  expect(maxGap).toBeLessThan(250)

  await page.waitForURL((url) => url.pathname === '/')
  await waitForChatReady(page)
  const violations = await page.evaluate(() => (window as unknown as { __cspViolations: Array<{ disposition: string }> }).__cspViolations)
  expect(violations.filter((v) => v.disposition === 'enforce')).toEqual([])
})

function testInfoNote(description: string) {
  test.info().annotations.push({ type: 'argon2-worker', description })
}
