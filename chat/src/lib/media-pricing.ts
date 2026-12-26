import type { MediaPricing } from './api'

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 })
/** `$1.20`, `$0.0925`, `$0.05`, `$0.0042`: cents, and up to four decimals where the price has them. */
export function formatUsd(value: number): string {
  return Number.isFinite(value) && value >= 0 ? usd.format(value) : ''
}

/**
 * The catalog's price for one request: a video's length times its price per
 * second (at the chosen resolution when the price differs by resolution), a
 * price per image, or a price per request. Null when the catalog gives none.
 */
export function describeMediaPrice(
  pricing: MediaPricing | null | undefined,
  choice: { duration?: number | null; resolution?: string | null } = {},
): string | null {
  if (!pricing) return null
  const unitPrice = (choice.resolution ? pricing.by_resolution?.[choice.resolution] : undefined) ?? pricing.usd
  if (!Number.isFinite(unitPrice)) return null
  if (pricing.unit === 'second') {
    const upTo = pricing.up_to ? 'up to ' : ''
    const rate = `${upTo}${formatUsd(unitPrice)} per second`
    return choice.duration ? `${choice.duration} seconds at ${rate}: ${upTo}${formatUsd(unitPrice * choice.duration)}` : rate
  }
  if (pricing.unit === 'image') return `${formatUsd(unitPrice)} per image`
  if (pricing.unit === 'request') return `${formatUsd(unitPrice)} per request`
  return null
}

/** The trust line for a media model (`/models/media`): these never run in a TEE. */
export const MEDIA_TRUST_NOTE = 'Non-TEE. Not end-to-end encrypted.'

/** A generous bound for the bytes of one second of video: fine detail in motion can take more than twice what a calm scene does. */
const BYTES_PER_SECOND: Record<string, number> = { '480p': 2_200_000, '720p': 4_900_000, '1080p': 11_000_000 }
/** How large a video of this length may become. */
export const videoBytes = (choice: { duration?: number; resolution?: string }): number =>
  (choice.duration ?? 5) * (BYTES_PER_SECOND[choice.resolution ?? ''] ?? BYTES_PER_SECOND['1080p'])
/** Whether a video of this length may not fit in what is left of the account's file storage. */
export function mayNotFit(usage: { used: number; limit: number } | null, choice: { duration?: number; resolution?: string }): boolean {
  if (!usage) return false
  return usage.used + videoBytes(choice) > usage.limit
}
