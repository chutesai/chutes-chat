/**
 * The prompt/reply budget of one turn.
 */

import { fdiv, intOrZero, pyInt } from './py'

export const DEFAULT_RESERVED_OUTPUT_TOKENS = 1024
/**
 * Fixed safety margin held back below the model's hard cap, on top of the
 * user-controlled `max_tokens` reservation: absorbs tokenizer drift between
 * our count and the provider's, so long chats don't 422 at the edge.
 */
export const DEFAULT_SAFETY_MARGIN_TOKENS = 2048
/**
 * How much of the window "Unlimited" (max_tokens = 0) holds back for the
 * reply when trimming history: the model's output cap, but at most this and
 * at most a quarter of the window.
 */
export const UNLIMITED_RESERVED_OUTPUT_TOKENS = 16384

function isUnlimited(requestedMaxTokens: unknown): boolean {
  return Math.max(0, intOrZero(requestedMaxTokens)) === 0
}

/** The reply budget a `max_tokens` setting asks for: 0 ("Unlimited") asks for the model's output cap. */
function requestedOutputTokens(requestedMaxTokens: unknown, modelMaxOutput: number): number {
  const requested = Math.max(0, intOrZero(requestedMaxTokens))
  return requested === 0 ? modelMaxOutput : requested
}

export interface ContextLimitInput {
  modelContextLimit: number | null | undefined
  modelMaxOutput: number | null | undefined
  requestedMaxTokens: number | null | undefined
  contextMaxTokens: unknown
  modelKnown?: boolean
}

/**
 * The prompt budget: the window minus the reply reservation (capped at 75%
 * of the window) and a safety margin (2048 or 5% of the window), then the
 * user's `context_max_tokens` cap. Unknown-model fallbacks never collapse the
 * prompt budget to zero.
 */
export function computeContextLimit({
  modelContextLimit,
  modelMaxOutput,
  requestedMaxTokens,
  contextMaxTokens,
  modelKnown = true,
}: ContextLimitInput): number {
  const safeContextLimit = Math.max(0, intOrZero(modelContextLimit))
  const safeMaxOutput = Math.max(0, intOrZero(modelMaxOutput))
  const requestedOutput = requestedOutputTokens(requestedMaxTokens, safeMaxOutput)

  const defaultReserve = safeMaxOutput > 0
    ? Math.min(safeMaxOutput, DEFAULT_RESERVED_OUTPUT_TOKENS)
    : DEFAULT_RESERVED_OUTPUT_TOKENS

  let effectiveRequested = requestedOutput
  if (safeMaxOutput > 0) effectiveRequested = Math.min(effectiveRequested, safeMaxOutput)
  if (isUnlimited(requestedMaxTokens)) {
    effectiveRequested = Math.min(effectiveRequested, UNLIMITED_RESERVED_OUTPUT_TOKENS)
    if (safeContextLimit > 0) effectiveRequested = Math.min(effectiveRequested, fdiv(safeContextLimit, 4))
  }
  if (!modelKnown && safeContextLimit > 0) {
    // Catalog miss: the window and output cap are both a 16384 guess; split it
    // so neither the prompt nor the reply collapses.
    effectiveRequested = Math.min(effectiveRequested, fdiv(safeContextLimit, 2))
  }
  let reservedOutput = Math.max(effectiveRequested, defaultReserve)

  if (safeContextLimit > 0) {
    const safetyMargin = Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.max(0, fdiv(safeContextLimit, 20)))
    reservedOutput += safetyMargin
    // Always keep at least 25% of the window for the prompt.
    reservedOutput = Math.min(reservedOutput, fdiv(safeContextLimit * 3, 4))
  }

  let contextLimit = Math.max(0, safeContextLimit - reservedOutput)

  if (contextMaxTokens !== null && contextMaxTokens !== undefined) {
    const maxTokensValue = pyInt(contextMaxTokens)
    if (maxTokensValue !== null && maxTokensValue > 0) {
      if (contextLimit > 0) {
        contextLimit = Math.min(contextLimit, maxTokensValue)
      } else {
        // No window known: the user's cap is the only one, so reserve the
        // reply out of it (at most 75% of it).
        const overrideReserved = Math.min(reservedOutput, fdiv(maxTokensValue * 3, 4))
        contextLimit = maxTokensValue - overrideReserved
      }
    }
  }

  return contextLimit
}

export interface GenerationMaxTokensInput {
  modelContextLimit: number | null | undefined
  modelMaxOutput: number | null | undefined
  requestedMaxTokens: number | null | undefined
  promptTokens: number | null | undefined
  promptOverheadTokens?: number | null
}

/**
 * The reply's `max_tokens`, clamped to what the window has left after the
 * prompt (its count plus the chat-template overhead the trimmer reserved) and
 * the safety margin. Returns 0 (send no `max_tokens`) only for "Unlimited"
 * when what fits can't be computed.
 */
export function computeGenerationMaxTokens({
  modelContextLimit,
  modelMaxOutput,
  requestedMaxTokens,
  promptTokens,
  promptOverheadTokens = 0,
}: GenerationMaxTokensInput): number {
  const unlimited = isUnlimited(requestedMaxTokens)
  const safeMaxOutput = Math.max(0, intOrZero(modelMaxOutput))
  let effectiveMaxTokens = requestedOutputTokens(requestedMaxTokens, safeMaxOutput)

  if (safeMaxOutput > 0) effectiveMaxTokens = Math.min(effectiveMaxTokens, safeMaxOutput)

  let remainingWindow: number | null = null
  const safeContextLimit = Math.max(0, intOrZero(modelContextLimit))
  if (safeContextLimit > 0 && promptTokens !== null && promptTokens !== undefined) {
    const safetyMargin = Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.max(0, fdiv(safeContextLimit, 20)))
    remainingWindow = safeContextLimit
      - Math.max(0, intOrZero(promptTokens))
      - Math.max(0, intOrZero(promptOverheadTokens))
      - safetyMargin
  }

  if (unlimited && (effectiveMaxTokens <= 0 || remainingWindow === null || remainingWindow <= 0)) {
    // "Unlimited" where what fits is unknown: leave the cap to the engine.
    return 0
  }

  if (remainingWindow !== null) {
    effectiveMaxTokens = remainingWindow > 0 ? Math.min(effectiveMaxTokens, remainingWindow) : 1
  }

  return Math.max(1, effectiveMaxTokens)
}
