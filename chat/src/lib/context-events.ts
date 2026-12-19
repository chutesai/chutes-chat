import type { SendMessageContextStats } from '@/lib/api'
import type { ContextEvent } from '@/lib/types'

export function formatTokenDelta(
  originalTokens: number | null | undefined,
  finalTokens: number | null | undefined,
): string | null {
  const orig = typeof originalTokens === 'number' ? Math.round(originalTokens) : null
  const fin = typeof finalTokens === 'number' ? Math.round(finalTokens) : null
  if (orig === null || fin === null) return null
  const fmt = (n: number) => `${n} token${n === 1 ? '' : 's'}`
  return `${fmt(orig)} -> ${fmt(fin)}`
}

export function buildContextEventFromStats(
  stats: SendMessageContextStats,
): ContextEvent | undefined {
  // The persisted per-message event is narrower than raw context_stats:
  // `summary_used` here means "a new summary was generated on this turn",
  // not "a summary exists in the composed context".
  const newSummaryGenerated = Boolean(stats.generated_summary)
  const trimmed = Boolean(stats.trimmed) && !newSummaryGenerated
  const summaryFailed = Boolean(stats.summary_failed)
  if (!newSummaryGenerated && !trimmed && !summaryFailed) return undefined
  return {
    original_tokens: stats.original_tokens,
    final_tokens: stats.final_tokens,
    summary_used: newSummaryGenerated,
    trimmed,
    strategy: stats.strategy ?? undefined,
    ...(summaryFailed ? { summary_failed: true } : undefined),
  }
}

/**
 * A plain trim notice ("Messages trimmed (...)"): context was cut with no
 * new summary and no failed summarization. Only these are suppressed by the
 * `hide_trim_notices` chat UI setting; summary notices are rare and
 * summary-failure notices report a problem, so both always show.
 */
export function isTrimOnlyContextEvent(
  ev: ContextEvent | null | undefined,
): boolean {
  return Boolean(ev?.trimmed) && !ev?.summary_used && !ev?.summary_failed
}

export function formatContextEventText(
  ev: NonNullable<ContextEvent>,
): string {
  const delta = formatTokenDelta(ev.original_tokens, ev.final_tokens)
  if (ev.summary_failed) {
    // Summarization was attempted and produced nothing; any token drop came
    // from hard-trimming the oldest messages. Saying "summarized" here would
    // send users looking for a summary that does not exist.
    if (ev.trimmed) {
      return delta
        ? `Summarization failed — oldest messages trimmed instead (${delta}).`
        : 'Summarization failed — oldest messages trimmed instead.'
    }
    return 'Summarization failed — context left unchanged.'
  }
  if (ev.summary_used) {
    return delta ? `Chat messages summarized (${delta}).` : 'Chat messages summarized.'
  }
  return delta ? `Messages trimmed (${delta}).` : 'Messages trimmed.'
}

export function formatContextStatsText(
  stats: SendMessageContextStats,
): string | null {
  const event = buildContextEventFromStats(stats)
  if (!event) return null
  if (event.summary_failed || event.summary_used) return formatContextEventText(event)

  const delta = formatTokenDelta(stats.original_tokens, stats.final_tokens)
  const isRemoveOldest = stats.strategy === 'remove_oldest'
  // Mirror the modal: backend reports either trim_message_count or
  // trim_target_percent based on which knob the user actually configured,
  // never both. Render whichever one is populated.
  const targetMessageCount = isRemoveOldest && typeof stats.trim_message_count === 'number'
    ? Math.max(0, Math.round(stats.trim_message_count))
    : null
  const targetPercent = isRemoveOldest && targetMessageCount === null && typeof stats.trim_target_percent === 'number'
    ? Math.round(stats.trim_target_percent)
    : null
  const targetText = targetMessageCount !== null
    ? `removed ${targetMessageCount} message${targetMessageCount === 1 ? '' : 's'}`
    : targetPercent !== null
      ? `removed ${targetPercent}%`
      : null
  const detailParts = [targetText, delta].filter(Boolean).join(', ')
  const trimLabel = isRemoveOldest ? 'Oldest messages trimmed' : 'Messages trimmed'
  return detailParts ? `${trimLabel} (${detailParts}).` : `${trimLabel}.`
}
