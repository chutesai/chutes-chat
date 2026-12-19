import { describe, it, expect } from 'vitest'
import {
  buildPresetFromParams,
  describeSamplingParams,
  extractSamplingParams,
  resolveModelSwitchParams,
  samplingParamsEqual,
} from '@/lib/utils/modelPresets'

const QWEN = 'Qwen/Qwen3.6-27B-TEE'
const DEEPSEEK = 'deepseek-ai/DeepSeek-V3-0324'
const GLM = 'zai-org/GLM-4.6'

describe('extractSamplingParams', () => {
  it('keeps only set sampling keys and reports them as adjusted', () => {
    const { params, adjustedKeys } = extractSamplingParams({
      model: QWEN,
      temperature: 0.8,
      top_p: null,
      max_tokens: 0,
      context_max_tokens: 8000,
      reasoning_enabled: true,
    })
    expect(params).toEqual({ temperature: 0.8, max_tokens: 0 })
    expect(adjustedKeys).toEqual(['temperature', 'max_tokens'])
  })

  it('tolerates a missing source', () => {
    expect(extractSamplingParams(null)).toEqual({ params: {}, adjustedKeys: [] })
  })
})

describe('buildPresetFromParams', () => {
  it('saves what the panel shows: adjusted params the model has a control for', () => {
    const preset = buildPresetFromParams(
      // top_k lingers in memory but was reset (not adjusted); min_p was
      // inherited from a previous model and this one has no control for it.
      { temperature: 0.9, top_k: 40, min_p: 0.05, max_tokens: 4096 },
      new Set(['temperature', 'min_p', 'max_tokens']),
      ['temperature', 'top_p', 'top_k'],
    )
    expect(preset).toEqual({ temperature: 0.9, max_tokens: 4096 })
  })

  it('drops non-numeric values instead of sending them to the API', () => {
    const preset = buildPresetFromParams({ temperature: NaN, top_p: '0.9' }, new Set(['temperature', 'top_p']), ['temperature', 'top_p'])
    expect(preset).toEqual({})
  })
})

describe('samplingParamsEqual', () => {
  it('treats missing, null and undefined as the same "default"', () => {
    expect(samplingParamsEqual({ temperature: 0.9 }, { temperature: 0.9, top_p: null })).toBe(true)
    expect(samplingParamsEqual({}, null)).toBe(true)
  })

  it('detects changed, added and removed params', () => {
    expect(samplingParamsEqual({ temperature: 0.9 }, { temperature: 0.91 })).toBe(false)
    expect(samplingParamsEqual({ temperature: 0.9 }, { temperature: 0.9, top_k: 40 })).toBe(false)
    expect(samplingParamsEqual({ temperature: 0.9, top_k: 40 }, { temperature: 0.9 })).toBe(false)
  })

  it('does not confuse an explicit 0 with "default"', () => {
    expect(samplingParamsEqual({ max_tokens: 0 }, {})).toBe(false)
  })
})

describe('describeSamplingParams', () => {
  it('summarizes a preset in slider order', () => {
    expect(describeSamplingParams({ top_p: 0.95, temperature: 0.9 })).toBe('Temp 0.9 · Top P 0.95')
  })

  it('spells out the unlimited sentinels and the empty preset', () => {
    expect(describeSamplingParams({ max_tokens: 0, top_k: -1 })).toBe('Max tokens unlimited · Top K unlimited')
    expect(describeSamplingParams({})).toBe('All defaults')
  })
})

describe('resolveModelSwitchParams', () => {
  const base = {
    currentModel: QWEN,
    samplingParams: { [QWEN]: { temperature: 0.8 } },
    adjustedParams: { [QWEN]: new Set(['temperature']) },
    usedInThisChat: new Set([QWEN]),
    presets: null,
  }

  it('applies the saved preset for a model this chat has not used', () => {
    const result = resolveModelSwitchParams({
      ...base,
      targetModel: DEEPSEEK,
      presets: { [DEEPSEEK]: { temperature: 0.6, max_tokens: 4096 } },
    })
    expect(result).toEqual({
      params: { temperature: 0.6, max_tokens: 4096 },
      adjustedKeys: ['temperature', 'max_tokens'],
      source: 'preset',
    })
  })

  it('prefers the preset over values left behind by another chat', () => {
    // DEEPSEEK has remembered values, but not from this chat.
    const result = resolveModelSwitchParams({
      ...base,
      targetModel: DEEPSEEK,
      samplingParams: { ...base.samplingParams, [DEEPSEEK]: { temperature: 0.3 } },
      adjustedParams: { ...base.adjustedParams, [DEEPSEEK]: new Set(['temperature']) },
      presets: { [DEEPSEEK]: { temperature: 0.6 } },
    })
    expect(result.source).toBe('preset')
    expect(result.params).toEqual({ temperature: 0.6 })
  })

  it("restores this chat's own values when switching back, even over a preset", () => {
    const result = resolveModelSwitchParams({
      ...base,
      currentModel: DEEPSEEK,
      targetModel: QWEN,
      usedInThisChat: new Set([QWEN, DEEPSEEK]),
      presets: { [QWEN]: { temperature: 1.2 } },
    })
    expect(result).toEqual({ params: { temperature: 0.8 }, adjustedKeys: ['temperature'], source: 'chat' })
  })

  it('restores "all defaults" for a model this chat used with nothing adjusted', () => {
    const result = resolveModelSwitchParams({
      ...base,
      targetModel: GLM,
      usedInThisChat: new Set([QWEN, GLM]),
      presets: { [GLM]: { temperature: 1.2 } },
    })
    expect(result).toEqual({ params: {}, adjustedKeys: [], source: 'chat' })
  })

  it('an empty preset means "all defaults", not "inherit"', () => {
    const result = resolveModelSwitchParams({ ...base, targetModel: GLM, presets: { [GLM]: {} } })
    expect(result).toEqual({ params: {}, adjustedKeys: [], source: 'preset' })
  })

  it('falls back to values remembered from another chat when there is no preset', () => {
    const result = resolveModelSwitchParams({
      ...base,
      targetModel: DEEPSEEK,
      samplingParams: { ...base.samplingParams, [DEEPSEEK]: { top_p: 0.9 } },
      adjustedParams: { ...base.adjustedParams, [DEEPSEEK]: new Set(['top_p']) },
      presets: { [GLM]: { temperature: 1.2 } },
    })
    expect(result).toEqual({ params: { top_p: 0.9 }, adjustedKeys: ['top_p'], source: 'session' })
  })

  it("inherits the current model's values AND adjusted keys as the last resort", () => {
    const result = resolveModelSwitchParams({ ...base, targetModel: GLM })
    expect(result).toEqual({ params: { temperature: 0.8 }, adjustedKeys: ['temperature'], source: 'inherited' })
    // A copy, so editing the new model's values can't mutate the old one's.
    expect(result.params).not.toBe(base.samplingParams[QWEN])
  })

  it('ignores junk keys stored in a preset', () => {
    const result = resolveModelSwitchParams({
      ...base,
      targetModel: GLM,
      presets: { [GLM]: { temperature: 0.7, context_max_tokens: 8000 } as any },
    })
    expect(result.params).toEqual({ temperature: 0.7 })
  })
})
