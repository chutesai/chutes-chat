/** Reading a relay's answer body without holding more than a bound: the read stops (and cancels) past `limit`. */

import { concat } from '../e2e/bytes'

/** The body's first bytes, at most `limit` + 1 (`over` when there were more than `limit`). */
export async function readAtMost(response: Response, limit: number): Promise<{ bytes: Uint8Array; over: boolean }> {
  const body = response.body
  if (!body) return { bytes: new Uint8Array(0), over: false }
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.length > limit) {
        parts.push(value.subarray(0, limit + 1 - total))
        void reader.cancel().catch(() => {})
        return { bytes: concat(...parts), over: true }
      }
      total += value.length
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return { bytes: concat(...parts), over: false }
}

/** The whole body when it is at most `limit` bytes, else null. */
export async function readBounded(response: Response, limit: number): Promise<Uint8Array | null> {
  const { bytes, over } = await readAtMost(response, limit)
  return over ? null : bytes
}
