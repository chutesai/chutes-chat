import { API_BASE } from './api-paths'

/**
 * Build settings. The chat build (astro.chat.config.mjs) defines the `PUBLIC_CHAT_*` values; `astro build` refuses
 * `PUBLIC_CHAT_TEST_MODE` unless `CHAT_E2E_BUILD=1` (the Playwright harness).
 */
export const config = {
  /** Browser HTTP base: the same-origin chat routes (lib/api-paths.ts). */
  API_URL: API_BASE,
  /**
   * Local test mode: shows the fake-user sign-in and sends the X-Chutes-Chat-Test-Mode header on every API call. The
   * backend honours both only in development/test environments.
   */
  TEST_MODE: import.meta.env.PUBLIC_CHAT_TEST_MODE === 'true',
  /**
   * End-to-end builds only. Code that must not even ship in a real build (the `__e2e*` window hooks in
   * components/chat/chat-app.tsx) tests `import.meta.env.PUBLIC_CHAT_E2E_BUILD` inline instead, so the bundler drops
   * it; this flag is for runtime checks.
   */
  E2E_HOOKS: import.meta.env.PUBLIC_CHAT_E2E_BUILD === '1',
  /** This build's id (service-worker cache names). */
  BUILD_ID: import.meta.env.PUBLIC_CHAT_BUILD_ID || 'dev',
} as const
