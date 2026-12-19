import { config } from './config'

/** Header the backend's TestModeMiddleware reads (dev/test environments only). */
export const TEST_MODE_HEADER = 'X-Chutes-Chat-Test-Mode'

export function isTestMode(): boolean {
  return config.TEST_MODE
}

/** `init` with the test-mode header added when test mode is on; untouched otherwise. */
export function withTestModeHeader(init: RequestInit = {}): RequestInit {
  if (!isTestMode()) return init
  const headers = new Headers(init.headers as HeadersInit | undefined)
  headers.set(TEST_MODE_HEADER, 'true')
  return { ...init, headers }
}
