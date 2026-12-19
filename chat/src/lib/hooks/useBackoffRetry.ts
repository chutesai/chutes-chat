import { useEffect, useRef } from 'react'

const BASE_DELAY_MS = 2000
const MAX_DELAY_MS = 30000
// Timed retries before only tab focus / network return trigger more.
const MAX_TIMED_RETRIES = 6

/**
 * Re-run `retry` while `pending` is true: after a capped exponential backoff,
 * and right away when the tab becomes visible again or the browser comes back
 * online. `attemptKey` must change each time an attempt finishes (e.g. the
 * array of failures it produced) so a repeated failure schedules the next,
 * longer wait; `pending` turning false resets the backoff.
 */
export function useBackoffRetry(pending: boolean, attemptKey: unknown, retry: () => void): void {
  const retryRef = useRef(retry)
  retryRef.current = retry
  const attemptRef = useRef(0)

  useEffect(() => {
    if (!pending) {
      attemptRef.current = 0
      return
    }
    const run = () => retryRef.current()
    const attempt = attemptRef.current++
    const timer = attempt < MAX_TIMED_RETRIES
      ? setTimeout(run, Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS))
      : null
    const runIfVisible = () => {
      if (document.visibilityState !== 'hidden') run()
    }
    document.addEventListener('visibilitychange', runIfVisible)
    window.addEventListener('online', runIfVisible)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', runIfVisible)
      window.removeEventListener('online', runIfVisible)
    }
  }, [pending, attemptKey])
}
