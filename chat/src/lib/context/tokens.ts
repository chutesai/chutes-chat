/**
 * Token counts: the ~4-characters-per-token heuristic, the count the server
 * uses without a tokenizer.
 */

import { fdiv, pyLen, pyStrip } from './py'

/**
 * ~4 characters per token is the rough English average for BPE-family
 * tokenizers. Slightly under-counting is acceptable because the context
 * budget already holds back a safety margin.
 */
export const FALLBACK_CHARS_PER_TOKEN = 4

/** The heuristic count of one text: 0 for empty or blank text, else at least 1. */
export function estimateTokenCount(text: string | null | undefined): number {
  if (!text || !pyStrip(text)) return 0
  return Math.max(1, fdiv(pyLen(text), FALLBACK_CHARS_PER_TOKEN))
}

/**
 * Where token counts come from: `batch` counts a list of texts (null:
 * unavailable), `single` one text. A wrong length or a non-integer reads as
 * unavailable.
 */
export interface TokenCounter {
  batch(model: string, texts: string[]): readonly unknown[] | null
  single(model: string, text: string): unknown
}

/** The production counter: the heuristic for every text. */
export const heuristicTokenCounter: TokenCounter = {
  batch: (_model, texts) => texts.map((text) => estimateTokenCount(text)),
  single: (_model, text) => estimateTokenCount(text),
}
