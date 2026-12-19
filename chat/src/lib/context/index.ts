/**
 * Context fitting and summaries in the browser, for end-to-end encrypted
 * inference: the turn preparation and "Summarize now" logic that
 * `/messages/send` and `/messages/summarize` run on the server (context
 * budget, trimming and summaries, generation messages, content parts).
 */

export type {
  ChatMessage,
  ContextTrimSettings,
  ModelFacts,
  SummaryAnswer,
  SummaryCall,
  SummaryRequest,
} from './types'
export { modelFactsFrom, UNKNOWN_MODEL_CONTEXT_LENGTH } from './types'

export {
  composeSystemPrompt,
  CONTEXT_SETTING_KEYS,
  coerceHistoryRoles,
  dateLine,
  ImagesNotAcceptedError,
  prepareTurn,
  resolveContextTrimSettings,
  summarizeNow,
  SummarizeNowRefused,
  trimWithSummarizationRetries,
  type PreparedTurn,
  type PrepareTurnInput,
  type SummarizeNowInput,
} from './turn'

export {
  applyContextTrimming,
  DEFAULT_SUMMARY_MODEL,
  MAX_SUMMARIZER_LLM_CALLS,
  NothingToSummarizeError,
  SUMMARIZE_DEADLINE_SECONDS,
  SUMMARY_RESPONSE_SCHEMA,
  SummarizationError,
  type ContextTrimResult,
  type GeneratedSummary,
} from './trimming'

export {
  buildGenerationMessages,
  normalizeSystemMessages,
  splitReasoningEntry,
  stripReasoningFromHistory,
  stripReasoningText,
} from './generation-messages'

export {
  annotateImageHandles,
  capImageParts,
  contentText,
  historyHasImages,
  IMAGE_TOKEN_ESTIMATE,
  MAX_IMAGE_PARTS,
  stripPrivatePartFields,
  textifyHistory,
  type ImageHandle,
} from './content-parts'

export { computeContextLimit, computeGenerationMaxTokens } from './context-budget'
export { estimateTokenCount, heuristicTokenCounter, type TokenCounter } from './tokens'
