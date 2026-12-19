import { describe, expect, it } from 'vitest'
import {
  compactPrice,
  estimateReplyCost,
  formatBalance,
  formatReplyCost,
  formatUsd,
  priceLine,
  shortModelName,
} from './chutes-pricing'

describe('formatUsd', () => {
  it('keeps catalog precision instead of rounding it away', () => {
    expect(formatUsd(12)).toBe('$12')
    expect(formatUsd(0.85)).toBe('$0.85')
    expect(formatUsd(3.85)).toBe('$3.85')
    expect(formatUsd(1.225)).toBe('$1.225')
    expect(formatUsd(1.5)).toBe('$1.50')
    expect(formatUsd(0.039)).toBe('$0.039')
    expect(formatUsd(0.05)).toBe('$0.05')
  })

  it('marks unknown prices', () => {
    expect(formatUsd(undefined)).toBe('?')
    expect(formatUsd(Number.NaN)).toBe('?')
  })
})

describe('formatBalance', () => {
  it('shows cents and never a negative balance', () => {
    expect(formatBalance(12.4)).toBe('$12.40')
    expect(formatBalance(0)).toBe('$0.00')
    expect(formatBalance(-0.31)).toBe('$0.00')
    expect(formatBalance(null)).toBe('—')
  })
})

describe('reply cost', () => {
  const model = { id: 'zai-org/GLM-5.3', pricing: { prompt: 1.225, completion: 3.85 } }

  it('charges the whole context plus the reply', () => {
    // 18.4k context * $1.225/M + 600 reply * $3.85/M
    expect(estimateReplyCost(model, 18_400)).toBeCloseTo(0.02485, 6)
    expect(formatReplyCost(estimateReplyCost(model, 18_400))).toBe('about $0.025')
  })

  it('says "under $0.01" for cheap replies and nothing without prices', () => {
    expect(formatReplyCost(estimateReplyCost({ ...model, pricing: { prompt: 0.1, completion: 0.3 } }))).toBe('under $0.01')
    expect(estimateReplyCost({ id: 'x' })).toBeNull()
    expect(formatReplyCost(null)).toBeNull()
  })

  it('builds the price line', () => {
    expect(priceLine(model)).toBe('$1.225 in / $3.85 out per 1M tokens')
    expect(priceLine({ id: 'x' })).toBeNull()
  })
})

describe('model labels and compact prices', () => {
  it('shortens model ids for labels', () => {
    expect(shortModelName('zai-org/GLM-5.3')).toBe('GLM-5.3')
    expect(shortModelName('Qwen/Qwen3.6-27B-TEE')).toBe('Qwen3.6-27B')
    expect(shortModelName(undefined)).toBe('Assistant')
  })

  it('builds the compact price', () => {
    expect(compactPrice({ id: 'x', pricing: { prompt: 0.85, completion: 2.65 } })).toBe('$0.85/$2.65')
    expect(compactPrice({ id: 'x' })).toBeNull()
  })
})
