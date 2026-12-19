import type { ModelSamplingPreset } from '@/lib/types'

export const SAMPLING_PARAM_KEYS = [
  'temperature', 'max_tokens', 'top_p', 'top_k', 'min_p',
  'repetition_penalty', 'frequency_penalty', 'presence_penalty',
] as const

export type SamplingParamKey = typeof SAMPLING_PARAM_KEYS[number]

// Pull the explicitly-set sampling values out of a settings blob (a chat's
// model_settings, the user's default_model_settings, a preset, ...). Every
// returned key counts as "manually adjusted": null/undefined means the
// parameter is left at its default and is dropped.
export function extractSamplingParams(
  source: Record<string, any> | null | undefined
): { params: Record<string, any>; adjustedKeys: string[] } {
  const params: Record<string, any> = {}
  const adjustedKeys: string[] = []
  if (!source) return { params, adjustedKeys }
  for (const key of SAMPLING_PARAM_KEYS) {
    if (source[key] !== null && source[key] !== undefined) {
      params[key] = source[key]
      adjustedKeys.push(key)
    }
  }
  return { params, adjustedKeys }
}

// The values a preset would hold for a model right now: only parameters the
// user actually adjusted, and only ones this model exposes a control for
// (max_tokens always has one). Values inherited from a previous model that
// the current one doesn't support stay out of the preset — what you see in
// the panel is what gets saved.
export function buildPresetFromParams(
  params: Record<string, any>,
  adjusted: ReadonlySet<string>,
  supportedParams: readonly string[]
): ModelSamplingPreset {
  const preset: Record<string, number> = {}
  for (const key of SAMPLING_PARAM_KEYS) {
    if (!adjusted.has(key)) continue
    if (key !== 'max_tokens' && !supportedParams.includes(key)) continue
    const value = params[key]
    if (typeof value === 'number' && Number.isFinite(value)) preset[key] = value
  }
  return preset
}

export function samplingParamsEqual(
  a: Record<string, any> | null | undefined,
  b: Record<string, any> | null | undefined
): boolean {
  for (const key of SAMPLING_PARAM_KEYS) {
    const av = a?.[key] ?? null
    const bv = b?.[key] ?? null
    if (av === null || bv === null) {
      if (av !== bv) return false
      continue
    }
    if (Math.abs(Number(av) - Number(bv)) > 1e-9) return false
  }
  return true
}

const SAMPLING_PARAM_LABELS: Record<SamplingParamKey, string> = {
  temperature: 'Temp',
  max_tokens: 'Max tokens',
  top_p: 'Top P',
  top_k: 'Top K',
  min_p: 'Min P',
  repetition_penalty: 'Rep. penalty',
  frequency_penalty: 'Freq. penalty',
  presence_penalty: 'Pres. penalty',
}

// "Temp 0.9 · Top P 0.95" — one-line summary of a preset for the panel.
export function describeSamplingParams(params: Record<string, any> | null | undefined): string {
  const parts: string[] = []
  for (const key of SAMPLING_PARAM_KEYS) {
    const value = params?.[key]
    if (value === null || value === undefined) continue
    const unlimited = (key === 'max_tokens' && value === 0) || (key === 'top_k' && value === -1)
    parts.push(`${SAMPLING_PARAM_LABELS[key]} ${unlimited ? 'unlimited' : value}`)
  }
  return parts.length > 0 ? parts.join(' · ') : 'All defaults'
}

export type ModelSwitchSource = 'chat' | 'preset' | 'session' | 'inherited'

export interface ModelSwitchResolution {
  params: Record<string, any>
  adjustedKeys: string[]
  source: ModelSwitchSource
}

// Decide which sampling values a chat gets when its model is switched to
// `targetModel`. In order:
//   1. 'chat'      — this chat was already on the target model this session
//                    (switching away and back): restore exactly what it had,
//                    even when that is "all defaults".
//   2. 'preset'    — the user's saved preset for the target model.
//   3. 'session'   — values remembered from another chat this session (for
//                    models without a preset).
//   4. 'inherited' — nothing known about the target: carry the current
//                    model's values over.
// A saved preset deliberately outranks (3): leftovers from whichever chat
// happened to be opened earlier must not beat what the user chose to save.
export function resolveModelSwitchParams({
  targetModel,
  currentModel,
  samplingParams,
  adjustedParams,
  usedInThisChat,
  presets,
}: {
  targetModel: string
  currentModel: string
  samplingParams: Record<string, Record<string, any>>
  adjustedParams: Record<string, Set<string>>
  usedInThisChat: ReadonlySet<string>
  presets: Record<string, ModelSamplingPreset> | null | undefined
}): ModelSwitchResolution {
  const remembered = samplingParams[targetModel]
  const rememberedAdjusted = () => Array.from(adjustedParams[targetModel] || [])

  if (usedInThisChat.has(targetModel)) {
    return { params: remembered || {}, adjustedKeys: rememberedAdjusted(), source: 'chat' }
  }

  const preset = presets?.[targetModel]
  if (preset) {
    return { ...extractSamplingParams(preset), source: 'preset' }
  }

  if (remembered && Object.keys(remembered).length > 0) {
    return { params: remembered, adjustedKeys: rememberedAdjusted(), source: 'session' }
  }

  return {
    params: { ...(samplingParams[currentModel] || {}) },
    adjustedKeys: Array.from(adjustedParams[currentModel] || []),
    source: 'inherited',
  }
}
