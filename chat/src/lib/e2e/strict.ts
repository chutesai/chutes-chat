/**
 * Strict mode: replies come as one sealed answer, shown when complete, instead of a stream. E2E v1 cannot detect a
 * chunk dropped or reordered in the middle of a stream; one sealed answer is protected whole. Off by default; kept in
 * this browser.
 */

const KEY = 'chutes-chat:e2e-strict'

export function bufferedRepliesEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function setBufferedReplies(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    // Storage unavailable: streamed replies, as by default.
  }
}
