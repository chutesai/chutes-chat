import { describe, expect, it } from 'vitest'

import {
  computeContextLimit,
  computeGenerationMaxTokens,
  DEFAULT_SAFETY_MARGIN_TOKENS,
  UNLIMITED_RESERVED_OUTPUT_TOKENS,
} from './context-budget'

function expectedSafetyMargin(modelContextLimit: number): number {
  return Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.max(0, Math.floor(modelContextLimit / 20)))
}

const limit = (
  modelContextLimit: number,
  modelMaxOutput: number,
  requestedMaxTokens: number,
  contextMaxTokens: number | null,
  modelKnown = true,
) => computeContextLimit({ modelContextLimit, modelMaxOutput, requestedMaxTokens, contextMaxTokens, modelKnown })

const reply = (
  modelContextLimit: number,
  modelMaxOutput: number,
  requestedMaxTokens: number,
  promptTokens: number | null,
  promptOverheadTokens = 0,
) => computeGenerationMaxTokens({ modelContextLimit, modelMaxOutput, requestedMaxTokens, promptTokens, promptOverheadTokens })

describe('computeContextLimit', () => {
  it('caps the reserved output to the model max output', () => {
    expect(limit(8192, 2048, 5000, null)).toBe(8192 - 2048 - expectedSafetyMargin(8192))
  })

  it('preserves prompt budget with the 75 percent cap', () => {
    expect(limit(1000, 5000, 5000, null)).toBe(250)
  })

  it('holds back the safety margin below the model cap', () => {
    const bigModel = 262144
    const requested = 18432
    const margin = expectedSafetyMargin(bigModel)
    expect(margin).toBeGreaterThan(0)
    expect(limit(bigModel, 0, requested, null)).toBe(bigModel - requested - margin)
  })

  it('caps the safety margin at 5 percent for small models', () => {
    const tiny = 1024
    const margin = expectedSafetyMargin(tiny)
    expect(margin).toBe(Math.floor(tiny / 20))
    expect(limit(tiny, 128, 128, null)).toBe(tiny - 128 - margin)
  })

  it('uses the context_max_tokens override when lower', () => {
    expect(limit(8192, 2048, 1024, 600)).toBe(600)
  })

  it('reserves the output out of the override when the model limit is unknown', () => {
    expect(limit(0, 0, 0, 700)).toBe(700 - Math.min(1024, Math.floor((700 * 3) / 4)))
  })

  it('keeps the requested reservation on a large override for an unknown window', () => {
    expect(limit(0, 0, 2048, 16384)).toBe(16384 - 2048)
  })

  it('does not collapse the prompt on a catalog miss', () => {
    const known = limit(16384, 16384, 16384, null)
    const unknown = limit(16384, 16384, 16384, null, false)
    expect(known).toBe(16384 - Math.floor((16384 * 3) / 4))
    const margin = Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.floor(16384 / 20))
    expect(unknown).toBe(16384 - (Math.floor(16384 / 2) + margin))
    expect(reply(16384, 16384, 16384, unknown)).toBe(Math.floor(16384 / 2))
  })

  it('keeps small requests on a catalog miss', () => {
    expect(limit(16384, 16384, 2048, null, false)).toBe(limit(16384, 16384, 2048, null))
  })

  it('reserves a bounded reply budget for Unlimited', () => {
    const unlimited = limit(131072, 65536, 0, null)
    expect(unlimited).toBe(131072 - UNLIMITED_RESERVED_OUTPUT_TOKENS - expectedSafetyMargin(131072))
    expect(reply(131072, 65536, 0, unlimited)).toBe(UNLIMITED_RESERVED_OUTPUT_TOKENS)
    expect(reply(131072, 65536, 0, 2000)).toBe(65536)
  })

  it('does not halve the prompt budget for Unlimited', () => {
    for (const [window, maxOutput, baseBudget] of [[131072, 65536, 128000], [262144, 262144, 259072]] as const) {
      const unlimited = limit(window, maxOutput, 0, null)
      expect(baseBudget - unlimited).toBeLessThanOrEqual(UNLIMITED_RESERVED_OUTPUT_TOKENS)
      expect(limit(window, maxOutput, maxOutput, null)).toBeLessThan(unlimited)
    }
  })

  it('keeps most of a small window for Unlimited', () => {
    expect(limit(40960, 40960, 0, null)).toBe(40960 - Math.floor(40960 / 4) - expectedSafetyMargin(40960))
    expect(limit(20000, 4000, 0, null)).toBe(20000 - 4000 - expectedSafetyMargin(20000))
    expect(limit(16384, 16384, 0, null, false)).toBeGreaterThanOrEqual(limit(16384, 16384, 16384, null, false))
  })

  it('reads numeric strings and ignores unusable overrides', () => {
    expect(limit(8192, 2048, 1024, '600' as unknown as number)).toBe(600)
    expect(limit(8192, 2048, 1024, 'abc' as unknown as number)).toBe(limit(8192, 2048, 1024, null))
    expect(limit(8192, 2048, 1024, 600.9)).toBe(600)
  })
})

describe('computeGenerationMaxTokens', () => {
  it('caps to the remaining context window', () => {
    expect(reply(131072, 65536, 65536, 100000)).toBe(131072 - 100000 - expectedSafetyMargin(131072))
  })

  it('holds back the safety margin', () => {
    const bigModel = 262144
    const prompt = 200000
    const requested = 60000
    const margin = expectedSafetyMargin(bigModel)
    expect(margin).toBeGreaterThan(0)
    expect(reply(bigModel, 0, requested, prompt)).toBe(requested)
    expect(bigModel - prompt - margin).toBeGreaterThanOrEqual(requested)
  })

  it('still caps to the model output', () => {
    expect(reply(8192, 2048, 5000, 1000)).toBe(2048)
  })

  it('sends an explicit cap for Unlimited', () => {
    expect(reply(8192, 2048, 0, 7000)).toBe(8192 - 7000 - expectedSafetyMargin(8192))
    expect(reply(8192, 2048, 0, 1000)).toBe(2048)
  })

  it('omits the cap for Unlimited when the fit is unknown', () => {
    expect(reply(40960, 40960, 0, null)).toBe(0)
    expect(reply(8192, 2048, 0, 8000)).toBe(0)
    expect(reply(8192, 2048, 2048, 8000)).toBe(1)
  })

  it('skips the window when the prompt tokens are unknown', () => {
    expect(reply(8192, 2048, 5000, null)).toBe(2048)
  })

  it('counts the template overhead', () => {
    const window = 262144
    const prompt = 196000
    const overhead = 4 * (700 - 32)
    const margin = expectedSafetyMargin(window)
    expect(overhead).toBeGreaterThan(margin)
    expect(reply(window, 65535, 65535, prompt, overhead)).toBe(window - prompt - overhead - margin)
  })
})
