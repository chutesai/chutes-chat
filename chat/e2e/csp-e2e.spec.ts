import { test, expect, type Page } from './fixtures'

/**
 * The nonce CSP (chat/worker/index.ts + lib/csp.ts) on signed-out pages: every
 * page response carries a fresh nonce and no 'unsafe-inline' for scripts,
 * every server-rendered <script> carries that nonce, and the page hydrates
 * without a single enforced CSP violation. Trusted Types is report-only:
 * its reports are attached to the result, not failed on.
 *
 * Runs in the `public` project (no sign-in).
 */

const FAKE_KEY = 'A'.repeat(43)

interface Violation {
  directive: string
  blocked: string
  disposition: string
  sample: string
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const list: unknown[] = []
    ;(window as unknown as { __cspViolations: unknown[] }).__cspViolations = list
    document.addEventListener('securitypolicyviolation', (e) => {
      list.push({ directive: e.effectiveDirective, blocked: e.blockedURI, disposition: e.disposition, sample: e.sample })
    })
  })
})

async function violations(page: Page): Promise<Violation[]> {
  return page.evaluate(() => (window as unknown as { __cspViolations: Violation[] }).__cspViolations)
}

/** True once React has hydrated the element (it carries a fiber). */
async function hydrated(page: Page, selector: string) {
  await expect.poll(() => page.evaluate((sel) => {
    const el = document.querySelector(sel)
    return Boolean(el && Object.keys(el).some((k) => k.startsWith('__reactFiber')))
  }, selector), { timeout: 30_000 }).toBe(true)
}

const PAGES = [
  { path: '/signin/', ready: 'button' },
  { path: `/s/csp-check-share#k=${FAKE_KEY}`, ready: '[data-testid="share-state"][data-state="unavailable"]' },
]

for (const { path, ready } of PAGES) {
  test(`${path.split('#')[0]}: per-request nonce CSP, no inline-script violations`, async ({ page, request }, testInfo) => {
    const response = (await page.goto(path))!
    expect(response.ok()).toBe(true)
    const headers = response.headers()
    const csp = headers['content-security-policy']
    expect(csp, 'page CSP header').toBeTruthy()
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src '))!
    const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(scriptSrc)?.[1]
    expect(nonce, 'script-src carries a nonce').toBeTruthy()
    expect(scriptSrc).toContain("'strict-dynamic'")
    expect(scriptSrc).not.toContain("'unsafe-inline'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('data:')
    expect(headers['content-security-policy-report-only']).toContain("require-trusted-types-for 'script'")
    expect(headers['strict-transport-security']).toContain('max-age=')
    expect(headers['cross-origin-opener-policy']).toBe('same-origin')
    expect(headers['x-frame-options']).toBe('DENY')

    // Every script the server rendered carries this response's nonce.
    const html = await response.text()
    const scriptTags = html.match(/<script\b[^>]*>/g) ?? []
    expect(scriptTags.length).toBeGreaterThan(0)
    for (const tag of scriptTags) expect(tag, tag).toContain(`nonce="${nonce}"`)

    // A second load gets a different nonce.
    const again = await request.get(path.split('#')[0])
    expect(again.headers()['content-security-policy']).not.toBe(csp)

    // The page actually runs (hydrates) under the policy.
    await hydrated(page, ready)
    // Let late chunks and effects run.
    await page.waitForTimeout(1_000)

    const all = await violations(page)
    const enforced = all.filter((v) => v.disposition === 'enforce')
    expect(enforced, JSON.stringify(enforced, null, 2)).toEqual([])
    const reports = all.filter((v) => v.disposition === 'report')
    if (reports.length) {
      testInfo.annotations.push({ type: 'trusted-types-report-only', description: JSON.stringify(reports) })
    }
  })
}

// The service worker's offline shell (chat/public/sw.js), against the real asset server under `wrangler dev`: every
// address it keeps answers 200 without a redirect (a redirected response can't answer a navigation), and the offline
// page carries the static policy, not a page nonce.
test('the offline shell: every address the service worker keeps, unredirected, with the static CSP', async ({ request }) => {
  const sw = await (await request.get('/sw.js')).text()
  const offline = /const OFFLINE_URL = '([^']+)'/.exec(sw)![1]
  const shell = [offline, ...[...sw.matchAll(/'(\/(?:icons|fonts)\/[^']+)'/g)].map((m) => m[1])]
  expect(shell.length).toBeGreaterThan(1)
  for (const path of shell) {
    const response = await request.get(path, { maxRedirects: 0 })
    expect(response.status(), path).toBe(200)
  }
  const page = await request.get(offline, { maxRedirects: 0 })
  const csp = page.headers()['content-security-policy']
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
  expect(csp).not.toContain('nonce-')
  expect(await page.text()).toContain('You\'re offline')
})
