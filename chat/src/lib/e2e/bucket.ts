/**
 * The evidence cache's public bucket nonces. The backend fetches an instance's TEE evidence when the instance is new and
 * then once a day, under a nonce anyone can recompute, so the browser checks its age itself and never trusts the cache's
 * own nonce:
 *
 *   nonce(chute_id, b) = hex(SHA-256("chutes-chat-evidence-nonce-v1" ‖ 0x00 ‖ utf8(chute_id) ‖ 0x00 ‖ uint64_be(b)))
 *   b = floor(unix_seconds / 300) at the fetch; accepted for two days
 *
 * A predictable nonce is safe: only a genuine TD holding the key can produce a quote over (nonce, key), an instance makes
 * its key inside the TD and keeps it until it stops, and a verdict built from the evidence still needs the key Chutes
 * lists now, current collateral and a current measurement row. The two days bound how long the key of an instance that
 * has ended could still pass.
 */

import { concat, sha256Hex, utf8 } from './bytes'

export const BUCKET_SECONDS = 300
/** Two days: the evidence is renewed once a day, and a renewal can fail for a while. */
const BUCKETS_ACCEPTED = (2 * 86_400) / BUCKET_SECONDS
export const BUCKET_LABEL = 'chutes-chat-evidence-nonce-v1'

export function currentBucket(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / BUCKET_SECONDS)
}

/** Whether evidence of `bucket` is accepted now: at most two days old (one bucket ahead for a device clock that is behind). */
export function bucketAccepted(bucket: number, nowMs = Date.now()): boolean {
  const now = currentBucket(nowMs)
  return Number.isSafeInteger(bucket) && bucket > now - BUCKETS_ACCEPTED && bucket <= now + 1
}

/** The end of the time in which evidence of `bucket` is accepted (ms). */
export function bucketAcceptedUntil(bucket: number): number {
  return (bucket + BUCKETS_ACCEPTED) * BUCKET_SECONDS * 1000
}

export async function bucketNonce(chuteId: string, bucket: number): Promise<string> {
  if (!Number.isSafeInteger(bucket) || bucket < 0) throw new Error('a bucket is a non-negative integer')
  const be = new Uint8Array(8)
  new DataView(be.buffer).setBigUint64(0, BigInt(bucket))
  return sha256Hex(concat(utf8(BUCKET_LABEL), new Uint8Array([0]), utf8(chuteId), new Uint8Array([0]), be))
}
