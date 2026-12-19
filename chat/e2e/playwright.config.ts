import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

/**
 * The chat Playwright e2e suite:
 * `pnpm test:chat:e2e` starts its own backend and frontend on dedicated ports and never reuses or touches anything
 * else:
 *   - backend: chat/e2e/e2e-backend.sh — the site API (E2E_BACKEND_DIR, default a sibling chutes-website-api) in
 *     development mode serving the chat site only, on E2E_BACKEND_PORT, a throwaway SQLite database recreated per
 *     run, random keys, chat test login on, the model catalog from chat/e2e/fixtures/model-catalog.json;
 *   - frontend: chat/e2e/e2e-frontend.sh — `astro build` of chat/ in test mode (PUBLIC_CHAT_TEST_MODE=true: the
 *     test-mode sign-in and the X-Chutes-Chat-Test-Mode header, which switches the backend to its deterministic LLM
 *     stub; CHAT_E2E_BUILD=1: the __e2e* window hooks), served by the chat Worker under `wrangler dev` on
 *     E2E_FRONTEND_PORT with the edge secret both share.
 * The `setup` project signs in through the test-mode sign-in, sets a PIN and saves the storage state (the session
 * cookie) every other project starts from.
 *
 * Ports: E2E_BACKEND_PORT, E2E_FRONTEND_PORT, E2E_INSPECTOR_PORT and E2E_STUB_PORT when set; otherwise 8340-8343, each
 * replaced by a free port when another process already listens on it.
 */

/**
 * The default ports, each one no process listens on (IPv4 or IPv6) and the environment doesn't name, or else a free one
 * the system picks. A child process binds them (Playwright reads this config synchronously), holding every port until
 * all are chosen so no two are the same.
 */
function freePorts(wanted: Record<string, number>, avoid: number[]): Record<string, number> {
  const script = `
    const net = require('node:net')
    const [wanted, avoid] = JSON.parse(process.argv[1])
    const held = []
    const listen = (port) => new Promise((resolve) => {
      const server = net.createServer()
      server.once('error', () => resolve(null))
      server.listen({ port }, () => { held.push(server); resolve(server.address().port) })
    })
    ;(async () => {
      const out = {}
      for (const [name, port] of Object.entries(wanted)) {
        let chosen = avoid.includes(port) ? null : await listen(port)
        while (chosen === null || avoid.includes(chosen)) chosen = await listen(0)
        out[name] = chosen
      }
      for (const server of held) server.close()
      process.stdout.write(JSON.stringify(out))
    })()`
  return JSON.parse(execFileSync(process.execPath, ['-e', script, JSON.stringify([wanted, avoid])], { encoding: 'utf8' }))
}

const DEFAULT_PORTS: Record<string, number> = { E2E_BACKEND_PORT: 8340, E2E_FRONTEND_PORT: 8341, E2E_INSPECTOR_PORT: 8342, E2E_STUB_PORT: 8343 }
const unset = Object.fromEntries(Object.entries(DEFAULT_PORTS).filter(([name]) => !process.env[name]))
const given = Object.keys(DEFAULT_PORTS).filter((name) => process.env[name]).map((name) => Number(process.env[name]))
// Chosen once, in the runner: the workers inherit the environment, so they and the servers read the same ports.
if (Object.keys(unset).length) {
  Object.assign(process.env, Object.fromEntries(Object.entries(freePorts(unset, given)).map(([name, port]) => [name, String(port)])))
}

const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT)
const FRONTEND_PORT = Number(process.env.E2E_FRONTEND_PORT)
const INSPECTOR_PORT = Number(process.env.E2E_INSPECTOR_PORT)
// The stand-in for the Chutes API and its E2E instances (e2e-backend.sh).
const STUB_PORT = Number(process.env.E2E_STUB_PORT)
// The edge secret between the chat Worker and the backend, new for every run.
process.env.E2E_EDGE_SECRET ||= randomBytes(32).toString('base64url')
// The scheduled jobs' bearer (the E2E evidence prefetch), new for every run.
process.env.E2E_JOBS_SECRET ||= randomBytes(32).toString('base64url')

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BASE_URL = `http://localhost:${FRONTEND_PORT}`
const STORAGE_STATE = fileURLToPath(new URL('./.auth/user.json', import.meta.url))
const serverEnv = {
  E2E_BACKEND_PORT: String(BACKEND_PORT),
  E2E_FRONTEND_PORT: String(FRONTEND_PORT),
  E2E_INSPECTOR_PORT: String(INSPECTOR_PORT),
  E2E_STUB_PORT: String(STUB_PORT),
  E2E_EDGE_SECRET: process.env.E2E_EDGE_SECRET,
  E2E_JOBS_SECRET: process.env.E2E_JOBS_SECRET,
  WRANGLER_SEND_METRICS: 'false',
  ASTRO_TELEMETRY_DISABLED: '1',
}

export default defineConfig({
  testDir: '.',
  testIgnore: ['fixtures/**', '.dist/**'],
  outputDir: './test-results',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 4,
  reporter: [['list'], ['html', { open: 'never', outputFolder: './playwright-report' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], storageState: STORAGE_STATE },
      dependencies: ['setup'],
      testIgnore: /(mobile-e2e|csp-e2e)\.spec\.ts/,
    },
    {
      // Signed-out pages (the CSP spec): no sign-in, so no `setup` dependency.
      name: 'public',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /csp-e2e\.spec\.ts/,
    },
    {
      // A phone-sized Chromium for the specs that matter on small screens (the list view, composer and sidebar
      // behave differently there).
      name: 'mobile',
      use: { ...devices['Pixel 7'], storageState: STORAGE_STATE },
      dependencies: ['setup'],
      testMatch: /(mobile-e2e|composer-typing-scroll-e2e|branch-switch-scroll-e2e)\.spec\.ts/,
    },
  ],

  webServer: [
    // Readiness comes from the servers' own "ready" lines, not a URL probe. A port already in use makes the server
    // exit (uvicorn can't bind; wrangler dev --port never moves to another port), which fails the run instead of
    // reusing it.
    {
      name: 'backend',
      command: 'bash chat/e2e/e2e-backend.sh',
      cwd: ROOT,
      wait: { stdout: /Application startup complete/ },
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
      env: serverEnv,
    },
    {
      name: 'frontend',
      command: 'bash chat/e2e/e2e-frontend.sh',
      cwd: ROOT,
      wait: { stdout: /Ready on http/ },
      reuseExistingServer: false,
      timeout: 300_000,
      stdout: 'ignore',
      stderr: 'pipe',
      env: serverEnv,
    },
  ],
})
