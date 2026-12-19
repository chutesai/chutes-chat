/**
 * The evidence cache's public bucket nonces. The backend fetches each chute's TEE evidence once per 5-minute bucket
 * under a nonce anyone can recompute, so the browser checks freshness itself and never trusts the cache's own nonce:
 *
 *   nonce(chute_id, b) = hex(SHA-256("chutes-chat-evidence-nonce-v1" ‖ 0x00 ‖ utf8(chute_id) ‖ 0x00 ‖ uint64_be(b)))
 *   b = floor(unix_seconds / 300); accepted b ∈ {now−2, now−1, now, now+1}
 *
 * A predictable nonce is safe: only a genuine TD holding the key can produce a quote over (nonce, key), and a verdict
 * built from it still needs current collateral and a current measurement row.
 */

import { concat, sha256Hex, utf8 } from './bytes'

export const BUCKET_SECONDS = 300
export const BUCKET_LABEL = 'chutes-chat-evidence-nonce-v1'

export function currentBucket(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / BUCKET_SECONDS)
}

/** The buckets whose evidence the browser accepts now: at most about 15 minutes old. */
export function bucketAccepted(bucket: number, nowMs = Date.now()): boolean {
  const now = currentBucket(nowMs)
  return Number.isSafeInteger(bucket) && bucket >= now - 2 && bucket <= now + 1
}

/** The end of the window in which evidence of `bucket` is accepted (ms). */
export function bucketAcceptedUntil(bucket: number): number {
  return (bucket + 3) * BUCKET_SECONDS * 1000
}

export async function bucketNonce(chuteId: string, bucket: number): Promise<string> {
  if (!Number.isSafeInteger(bucket) || bucket < 0) throw new Error('a bucket is a non-negative integer')
  const be = new Uint8Array(8)
  new DataView(be.buffer).setBigUint64(0, BigInt(bucket))
  return sha256Hex(concat(utf8(BUCKET_LABEL), new Uint8Array([0]), utf8(chuteId), new Uint8Array([0]), be))
}
