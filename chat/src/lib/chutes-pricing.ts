/**
 * Prices and costs for models. Every model call is billed to the user's own
 * Chutes balance, and the price is shown up front; catalog prices are USD
 * per 1M tokens.
 */

export interface PricedModel {
  id: string
  pricing?: { prompt?: number; completion?: number }
}

/** $0.85, $3.85, $12, $0.039 */
export function formatUsd(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
  if (Number.isInteger(value)) return `$${value}`
  // Catalog prices can carry a third decimal ($1.225); never round them away.
  const cents = Math.round(value * 100)
  if (Math.abs(value) < 0.1 || Math.abs(value * 100 - cents) > 1e-9) return `$${Number(value.toFixed(3))}`
  return `$${value.toFixed(2)}`
}

/** Balance, always to the cent: $12.40, $0.00 */
export function formatBalance(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `$${Math.max(0, value).toFixed(2)}`
}

/** "$0.85 in / $2.65 out per 1M tokens" */
export function priceLine(model: PricedModel): string | null {
  const p = model.pricing
  if (!p || (p.prompt === undefined && p.completion === undefined)) return null
  return `${formatUsd(p.prompt)} in / ${formatUsd(p.completion)} out per 1M tokens`
}

/** "$0.85/$2.65" (compact, for list rows) */
export function compactPrice(model: PricedModel): string | null {
  const p = model.pricing
  if (!p || (p.prompt === undefined && p.completion === undefined)) return null
  return `${formatUsd(p.prompt)}/${formatUsd(p.completion)}`
}

/**
 * Rough cost of one reply: the whole context goes in each time, plus the
 * reply itself. Long chats cost more per reply, so callers pass the chat's
 * real context size when they know it.
 */
export function estimateReplyCost(model: PricedModel, contextTokens = 12_000, replyTokens = 600): number | null {
  const p = model.pricing
  if (!p || typeof p.prompt !== 'number' || typeof p.completion !== 'number') return null
  return (contextTokens * p.prompt + replyTokens * p.completion) / 1_000_000
}

/** "about $0.02" / "under $0.01" */
export function formatReplyCost(cost: number | null): string | null {
  if (cost == null) return null
  if (cost < 0.01) return 'under $0.01'
  return `about ${formatUsd(cost)}`
}

export const LOW_BALANCE_USD = 1

/** "GLM-5.3" from "zai-org/GLM-5.3" (and "Qwen3.6-27B" from "...-TEE"). */
export function shortModelName(modelId: string | null | undefined): string {
  if (!modelId) return 'Assistant'
  return (modelId.split('/').pop() || modelId).replace(/-TEE$/i, '')
}
