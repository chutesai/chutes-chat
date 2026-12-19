import React, { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { Check, Pencil, X } from 'lucide-react'
import type { CachedSummary, SendMessageContextStats } from '@/lib/api'
import type { Message } from '@/lib/types'
import { shortModelName } from '@/lib/chutes-pricing'
import { stripReasoningForHistory } from '@/lib/message-history'
import { extractThinkingContent } from '@/lib/utils/thinkingContent'
import { summaryPrefixCoverage } from '@/lib/utils/summaryCoverage'
import { Modal, SmallButton, cn, fieldClass } from '@/components/ui'

/**
 * What the model sees: the messages in context, the summary standing in for
 * older ones, and the token counts of the last send, as a composition or a
 * diff.
 */

type ContextModalMode = 'composition' | 'diff'

export interface ContextDetailsModalProps {
  isOpen: boolean
  mode: ContextModalMode
  onClose: () => void
  messages: Message[]
  stripReasoningFromHistory: boolean
  contextStats?: SendMessageContextStats
  cachedSummary?: CachedSummary
  canDeleteSummary?: boolean
  isDeletingSummary?: boolean
  onDeleteSummary?: () => void
  onEditSummary?: (newText: string) => Promise<boolean> | boolean
  isSavingSummary?: boolean
  /** "Summarize now" — absent where it isn't available. */
  onSummarizeNow?: () => void
  isSummarizingNow?: boolean
  /**
   * The chat is on the Summarize strategy, so a cached summary covering a
   * prefix of the path applies to the next message even when the last
   * send's snapshot predates it.
   */
  summarizeStrategyActive?: boolean
}

interface ContextEntry {
  id?: string
  label: string
  content: string
  status?: 'kept' | 'summarized' | 'trimmed' | 'summary'
}

const formatTokenCount = (count?: number | null): string | null => {
  if (count === null || count === undefined) return null
  return count.toLocaleString()
}

const senderLabel = (message: Message) =>
  message.sender === 'user' ? 'You' : (message.model ? shortModelName(message.model) : 'Assistant')

const renderEntry = (entry: ContextEntry, index: number) => {
  const statusLabel = entry.status === 'summarized'
    ? 'Summarized'
    : entry.status === 'trimmed'
      ? 'Trimmed'
      : entry.status === 'summary'
        ? 'Summary'
        : null

  const statusClasses = entry.status === 'summarized'
    ? 'border-border border-l-accent bg-elevated'
    : entry.status === 'trimmed'
      ? 'border-border border-l-danger bg-danger-surface'
      : entry.status === 'summary'
        ? 'border-border border-l-success bg-success-surface'
        : 'border-border bg-elevated'

  // A retained <think> block is part of the composed context (stripping is
  // off), but a wall of raw reasoning buries the reply: collapse it.
  const hasThink = entry.content.includes('<think>')
  const { thinkingContent, cleanContent } = hasThink
    ? extractThinkingContent(entry.content)
    : { thinkingContent: '', cleanContent: entry.content }

  return (
    <div
      key={`${entry.id || 'entry'}-${index}`}
      data-testid="context-entry"
      data-context-status={entry.status || 'kept'}
      className={cn('border border-l-2 p-3', statusClasses)}
    >
      <div className="mb-2 flex items-center justify-between text-xs">
        <span className="font-mono text-[11px] text-muted">{entry.label}</span>
        {statusLabel ? (
          <span className="border border-border px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
            {statusLabel}
          </span>
        ) : null}
      </div>
      {hasThink && thinkingContent ? (
        <details data-testid="context-entry-reasoning" className="mb-2 border-l-2 border-border">
          <summary className="cursor-pointer select-none px-2 py-1 font-mono text-[11px] text-muted">
            Model reasoning — sent as part of this entry
          </summary>
          <div className="whitespace-pre-wrap break-words px-2 pb-2 text-xs leading-relaxed text-muted">{thinkingContent}</div>
        </details>
      ) : null}
      <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-reading">
        {(hasThink ? cleanContent.trim() : entry.content) || '<empty>'}
      </div>
    </div>
  )
}

export const ContextDetailsModal = memo(function ContextDetailsModal({
  isOpen,
  mode,
  onClose,
  messages,
  stripReasoningFromHistory,
  contextStats,
  cachedSummary,
  canDeleteSummary = false,
  isDeletingSummary = false,
  onDeleteSummary,
  onEditSummary,
  isSavingSummary = false,
  onSummarizeNow,
  isSummarizingNow = false,
  summarizeStrategyActive = false,
}: ContextDetailsModalProps) {
  const [isEditingSummary, setIsEditingSummary] = useState(false)
  const [editedSummaryText, setEditedSummaryText] = useState('')
  // The prop is the initial mode; the in-modal toggle doesn't propagate up.
  const [viewMode, setViewMode] = useState<ContextModalMode>(mode)
  useEffect(() => { setViewMode(mode) }, [mode])
  useEffect(() => {
    if (!isOpen) setIsEditingSummary(false)
  }, [isOpen])

  const activeMessages = isOpen ? messages : []

  const messageHistory = useMemo(() => {
    return activeMessages.map((message) => {
      const rawContent = message.content || ''
      const content = stripReasoningFromHistory && message.sender === 'assistant'
        ? stripReasoningForHistory(rawContent)
        : rawContent
      return { id: message.id, label: senderLabel(message), content }
    })
  }, [activeMessages, stripReasoningFromHistory])

  const strategy = contextStats?.strategy
  const contextMessageIds = contextStats?.context_message_ids
  const contextIdSet = useMemo(() => new Set(contextMessageIds || []), [contextMessageIds])
  const hasContextSnapshot = Array.isArray(contextMessageIds)
  const contextMessageCount = contextMessageIds?.length ?? 0
  const summaryInContext = Boolean(
    contextStats?.summary_in_context
    || contextStats?.summary_used
    || contextStats?.generated_summary?.text,
  )
  // Summarization was attempted on the last send and produced no summary.
  const summaryFailed = Boolean(contextStats?.summary_failed) && !summaryInContext
  const summaryFailureReason = contextStats?.summary_failure_reason || null
  // A cached summary newer than the last send's snapshot ("Summarize now",
  // or a summary saved since): the server applies a cached summary whenever
  // its ids are a prefix of the path, so show the composition the next
  // message gets instead of the stale snapshot.
  const cachedSummaryPrefixCount = useMemo(
    () => (summarizeStrategyActive && cachedSummary?.text
      ? summaryPrefixCoverage(messageHistory.map((entry) => entry.id), cachedSummary.message_ids)
      : 0),
    [summarizeStrategyActive, cachedSummary?.text, cachedSummary?.message_ids, messageHistory],
  )
  const summaryAhead = cachedSummaryPrefixCount > 0 && (
    !summaryInContext
    || messageHistory.slice(0, cachedSummaryPrefixCount).some((entry) => entry.id && contextIdSet.has(entry.id))
  )
  // Prefer the cached summary (latest persisted version, incl. edits) over
  // the send's snapshot; the diff's "After" column only shows in-context text.
  const summaryTextInContext = summaryAhead
    ? (cachedSummary?.text || null)
    : summaryInContext
      ? (cachedSummary?.text || contextStats?.generated_summary?.text || null)
      : null
  const summaryText = summaryTextInContext || cachedSummary?.text || null
  const summaryMessageIds = summaryInContext
    ? (cachedSummary?.message_ids || contextStats?.generated_summary?.message_ids || null)
    : null
  const summaryIdSet = useMemo(() => new Set(summaryMessageIds || []), [summaryMessageIds])
  const hasContextIdMatch = useMemo(() => {
    if (!hasContextSnapshot || contextIdSet.size === 0) return false
    return messageHistory.some((entry) => entry.id && contextIdSet.has(entry.id))
  }, [hasContextSnapshot, contextIdSet, messageHistory])
  // A snapshot whose ids match nothing in the current history describes a
  // different history state: treat it as absent.
  const snapshotStale = hasContextSnapshot && contextIdSet.size > 0 && !hasContextIdMatch
  const isSummaryMode = summaryInContext || (strategy === 'summarize' && !summaryFailed)
  const summaryIdCount = summaryIdSet.size
  const trimPercent = typeof contextStats?.trim_target_percent === 'number' ? contextStats.trim_target_percent : null
  const summarizePercent = typeof contextStats?.summarize_percent === 'number' ? contextStats.summarize_percent : null

  const resolvePercentCount = useCallback((total: number, percent: number | null) => {
    if (!percent || total <= 1) return 0
    const raw = Math.round(total * (percent / 100))
    return Math.max(1, Math.min(raw, total - 1))
  }, [])

  const resolvedTrimCount = useMemo(() => {
    if (strategy !== 'remove_oldest' || !contextStats?.trimmed) return 0
    if (hasContextSnapshot && messageHistory.length >= contextMessageCount) {
      const diff = messageHistory.length - contextMessageCount
      if (diff > 0) return diff
    }
    return resolvePercentCount(messageHistory.length, trimPercent)
  }, [strategy, contextStats?.trimmed, hasContextSnapshot, contextMessageCount, messageHistory.length, trimPercent, resolvePercentCount])

  const resolvedSummaryCount = useMemo(() => {
    if (!isSummaryMode) return 0
    if (summaryIdCount > 0) return Math.min(summaryIdCount, Math.max(0, messageHistory.length - 1))
    if (hasContextSnapshot && messageHistory.length >= contextMessageCount) {
      const diff = messageHistory.length - contextMessageCount
      if (diff > 0) return diff
    }
    return resolvePercentCount(messageHistory.length, summarizePercent)
  }, [isSummaryMode, summaryIdCount, hasContextSnapshot, contextMessageCount, messageHistory.length, summarizePercent, resolvePercentCount])

  const useContextIdMatch = hasContextSnapshot && contextIdSet.size > 0 && hasContextIdMatch
  const useSummaryIdMatch = summaryIdCount > 0
  const useOrderFallbackForTrim = !useContextIdMatch && resolvedTrimCount > 0
  const useOrderFallbackForSummary = !useSummaryIdMatch && resolvedSummaryCount > 0
  const keepIndexSet = useMemo(() => {
    if (!useOrderFallbackForTrim && !useOrderFallbackForSummary) return new Set<number>()
    const trimCount = useOrderFallbackForSummary ? resolvedSummaryCount : resolvedTrimCount
    const keepCount = Math.max(0, messageHistory.length - trimCount)
    const startIndex = Math.max(0, messageHistory.length - keepCount)
    const next = new Set<number>()
    for (let i = startIndex; i < messageHistory.length; i += 1) next.add(i)
    return next
  }, [useOrderFallbackForTrim, useOrderFallbackForSummary, resolvedSummaryCount, resolvedTrimCount, messageHistory.length])

  // Messages after the last snapshot id were added since (e.g. the reply to
  // that send): trimming only drops older messages, so they count as kept.
  const lastContextIndex = useMemo(() => {
    if (!useContextIdMatch) return -1
    let last = -1
    messageHistory.forEach((entry, index) => {
      if (entry.id && contextIdSet.has(entry.id)) last = index
    })
    return last
  }, [useContextIdMatch, messageHistory, contextIdSet])

  const entryStatuses = useMemo(() => {
    return messageHistory.map((entry, index) => {
      if (summaryAhead) return index < cachedSummaryPrefixCount ? 'summarized' as const : 'kept' as const
      if (!entry.id || !hasContextSnapshot) return 'kept' as const
      if (snapshotStale) {
        if (isSummaryMode && useSummaryIdMatch && summaryIdSet.has(entry.id)) return 'summarized' as const
        return 'kept' as const
      }
      if (isSummaryMode) {
        if (useContextIdMatch) {
          if (contextIdSet.has(entry.id)) return 'kept' as const
          return index > lastContextIndex ? 'kept' as const : 'summarized' as const
        }
        if (useSummaryIdMatch && summaryIdSet.has(entry.id)) return 'summarized' as const
        if (useOrderFallbackForSummary) return keepIndexSet.has(index) ? 'kept' as const : 'summarized' as const
        return 'kept' as const
      }
      if (useContextIdMatch) {
        if (contextIdSet.has(entry.id)) return 'kept' as const
        return index > lastContextIndex ? 'kept' as const : 'trimmed' as const
      }
      if (useOrderFallbackForTrim) return keepIndexSet.has(index) ? 'kept' as const : 'trimmed' as const
      return 'kept' as const
    })
  }, [
    messageHistory, hasContextSnapshot, snapshotStale, isSummaryMode, useSummaryIdMatch, summaryIdSet,
    contextIdSet, useOrderFallbackForSummary, useOrderFallbackForTrim, keepIndexSet, useContextIdMatch,
    lastContextIndex, summaryAhead, cachedSummaryPrefixCount,
  ])

  const beforeEntries = useMemo(
    () => messageHistory.map((entry, index) => ({ ...entry, status: entryStatuses[index] })),
    [messageHistory, entryStatuses],
  )

  const keptEntries = useMemo(() => {
    if (!hasContextSnapshot && !summaryAhead) return messageHistory
    return messageHistory.filter((_, index) => entryStatuses[index] === 'kept')
  }, [messageHistory, hasContextSnapshot, summaryAhead, entryStatuses])
  const summarizedEntryCount = useMemo(
    () => entryStatuses.filter((status) => status === 'summarized').length,
    [entryStatuses],
  )

  const afterEntries = useMemo(() => {
    const entries: ContextEntry[] = []
    if (summaryTextInContext) {
      entries.push({ id: 'summary', label: 'Summary', content: summaryTextInContext, status: 'summary' })
    }
    entries.push(...keptEntries.map((entry) => ({ ...entry, status: 'kept' as const })))
    return entries
  }, [summaryTextInContext, keptEntries])

  const originalTokenCount = contextStats?.original_tokens
  const finalTokenCount = contextStats?.final_tokens
  const originalTokens = formatTokenCount(originalTokenCount)
  const finalTokens = formatTokenCount(finalTokenCount)
  const tokenDelta = originalTokens && finalTokens
    ? originalTokenCount === finalTokenCount
      ? `${finalTokens} tokens`
      : `${originalTokens} -> ${finalTokens} tokens`
    : null

  // The backend reports either a percent or a message count per knob.
  const trimKnobLabel = strategy === 'remove_oldest'
    ? typeof contextStats?.trim_message_count === 'number'
      ? `Trim oldest: ${contextStats.trim_message_count} message${contextStats.trim_message_count === 1 ? '' : 's'}`
      : typeof contextStats?.trim_target_percent === 'number'
        ? `Trim oldest: ${contextStats.trim_target_percent}%`
        : null
    : null
  const summarizeKnobLabel = strategy === 'summarize'
    ? typeof contextStats?.summarize_message_count === 'number'
      ? `Summarize: ${contextStats.summarize_message_count} message${contextStats.summarize_message_count === 1 ? '' : 's'}`
      : typeof contextStats?.summarize_percent === 'number'
        ? `Summarize: ${contextStats.summarize_percent}%`
        : null
    : null

  const metaItems = [
    tokenDelta,
    strategy ? `Strategy: ${strategy}` : null,
    trimKnobLabel,
    summarizeKnobLabel,
    contextStats?.summary_model ? `Summary model: ${shortModelName(contextStats.summary_model)}` : null,
  ].filter(Boolean) as string[]

  const tokenStats: Array<[string, string]> = ([
    ['Tokens sent', formatTokenCount(finalTokenCount)],
    ['Before trimming', originalTokenCount !== finalTokenCount ? formatTokenCount(originalTokenCount) : null],
    ['System prompt', formatTokenCount(contextStats?.system_prompt_tokens)],
    ['Context budget', formatTokenCount(contextStats?.target_limit ?? contextStats?.context_limit)],
    ['Model context window', formatTokenCount(contextStats?.model_context_limit)],
    ['Max context tokens (your setting)', formatTokenCount(contextStats?.context_max_tokens)],
  ] as Array<[string, string | null]>).filter((row): row is [string, string] => row[1] !== null)

  const emptyState = (
    <div className="border border-border bg-surface p-6 text-sm text-muted">
      No context details yet. Send a message to see what the model receives.
    </div>
  )

  const headingId = 'context-details-heading'

  return (
    <Modal isOpen={isOpen} onClose={onClose} labelledBy={headingId} className="max-w-5xl" testId="context-details-modal">
      <div className="sticky top-0 z-10 border-b border-border bg-elevated p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <h2 id={headingId} className="text-lg font-medium tracking-[-0.02em]">
              {viewMode === 'diff' ? 'Context diff' : 'Context'}
            </h2>
            <div className="inline-flex items-center border border-boundary text-xs">
              <button
                type="button"
                data-testid="context-mode-composition"
                aria-pressed={viewMode === 'composition'}
                onClick={() => setViewMode('composition')}
                className={cn('px-2.5 py-1', viewMode === 'composition' ? 'bg-action text-action-fg' : 'text-muted hover:bg-surface hover:text-fg')}
              >
                Composition
              </button>
              <button
                type="button"
                data-testid="context-mode-diff"
                aria-pressed={viewMode === 'diff'}
                onClick={() => setViewMode('diff')}
                className={cn('px-2.5 py-1', viewMode === 'diff' ? 'bg-action text-action-fg' : 'text-muted hover:bg-surface hover:text-fg')}
              >
                Diff
              </button>
            </div>
          </div>
          <button type="button" onClick={onClose} className="inline-flex h-8 w-8 items-center justify-center border border-border text-muted hover:border-boundary hover:text-fg" aria-label="Close context details">
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {(onSummarizeNow || (canDeleteSummary && onDeleteSummary)) ? (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-muted">
            {onSummarizeNow ? (
              <SmallButton
                data-testid="context-modal-summarize-now"
                onClick={onSummarizeNow}
                disabled={isSummarizingNow}
                title="Summarize everything before your latest message now (billed to your Chutes balance). The auto-summarize count starts over from there."
              >
                {isSummarizingNow ? 'Summarizing…' : 'Summarize now'}
              </SmallButton>
            ) : null}
            {canDeleteSummary && onDeleteSummary ? (
              <>
                <SmallButton variant="danger" onClick={onDeleteSummary} disabled={isDeletingSummary}>
                  {isDeletingSummary ? 'Deleting…' : 'Delete cached summary'}
                </SmallButton>
                <span>Deletes the stored summary used for future context.</span>
              </>
            ) : null}
          </div>
        ) : null}
        {metaItems.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted">
            {metaItems.map((item) => (
              <span key={item} className="border border-border px-2 py-0.5 font-mono text-[11px]">{item}</span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="p-5">
        {tokenStats.length > 0 ? (
          <dl
            data-testid="context-token-stats"
            className="mb-4 grid grid-cols-2 gap-px overflow-hidden border border-border bg-border text-sm sm:grid-cols-3"
          >
            {tokenStats.map(([label, value]) => (
              <div key={label} className="bg-elevated px-3 py-2">
                <dt className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted">{label}</dt>
                <dd className="mt-1 font-mono text-[15px] tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {summaryFailed ? (
          <div data-testid="summary-failed-banner" className="mb-4 border-l-2 border-warning bg-warning-surface p-3 text-sm">
            <div className="font-semibold">Summarization failed on the last message</div>
            <div className="mt-1 text-reading">
              {summaryText
                ? (contextStats?.trimmed
                  ? 'The oldest messages were trimmed from context instead. Your stored summary was kept and is still editable below.'
                  : 'The context was sent unchanged. Your stored summary was kept and is still editable below.')
                : (contextStats?.trimmed
                  ? 'The oldest messages were trimmed from context instead, so there is no summary to view or edit.'
                  : 'The context was sent unchanged, and there is no summary to view or edit.')}
              {' '}It retries automatically on the next send; if this keeps happening, pick a different summary model in the chat&apos;s AI settings.
            </div>
            {summaryFailureReason ? <div className="mt-1 text-xs text-muted">{summaryFailureReason}</div> : null}
          </div>
        ) : null}

        {messageHistory.length === 0 ? (
          emptyState
        ) : viewMode === 'diff' ? (
          <div className="grid gap-6 md:grid-cols-2">
            <div className="space-y-3" data-testid="context-diff-before">
              <div className="text-sm font-semibold">Before (full history)</div>
              {beforeEntries.map(renderEntry)}
            </div>
            <div className="space-y-3" data-testid="context-diff-after">
              <div className="text-sm font-semibold">{summaryAhead ? 'After (context for your next message)' : 'After (context sent to the model)'}</div>
              {afterEntries.length > 0 ? afterEntries.map(renderEntry) : emptyState}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {summaryText ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold">
                    {summaryAhead
                      ? 'Summary (used from your next message)'
                      : summaryInContext ? 'Summary in context' : 'Stored summary (not used in the last send)'}
                  </div>
                  {onEditSummary && !isEditingSummary ? (
                    <button
                      type="button"
                      data-testid="summary-edit-button"
                      onClick={() => { setEditedSummaryText(summaryText); setIsEditingSummary(true) }}
                      className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted hover:bg-surface hover:text-fg"
                    >
                      <Pencil className="h-3 w-3" /> Edit
                    </button>
                  ) : null}
                </div>
                {isEditingSummary ? (
                  <div className="space-y-2 border border-fg bg-elevated p-3">
                    <textarea
                      data-testid="summary-edit-textarea"
                      aria-label="Summary"
                      value={editedSummaryText}
                      onChange={(e) => setEditedSummaryText(e.target.value)}
                      className={cn('min-h-[120px] w-full resize-y p-3 text-sm leading-relaxed', fieldClass)}
                      placeholder="Edit the summary…"
                    />
                    <p className="text-xs text-muted">Saved encrypted, like your messages.</p>
                    <div className="flex items-center justify-end gap-2">
                      <SmallButton variant="ghost" onClick={() => setIsEditingSummary(false)}>Cancel</SmallButton>
                      <SmallButton
                        variant="primary"
                        data-testid="summary-save-button"
                        onClick={async () => {
                          const saved = await Promise.resolve(onEditSummary?.(editedSummaryText))
                          if (saved) setIsEditingSummary(false)
                        }}
                        disabled={isSavingSummary || editedSummaryText.trim() === summaryText.trim() || !editedSummaryText.trim()}
                      >
                        <Check className="h-3 w-3" /> {isSavingSummary ? 'Saving…' : 'Save'}
                      </SmallButton>
                    </div>
                  </div>
                ) : (
                  renderEntry({ id: 'summary', label: 'Summary', content: summaryText, status: 'summary' }, 0)
                )}
              </div>
            ) : null}
            <div className="space-y-2">
              <div className="text-sm font-semibold" data-testid="context-composition-count">
                Messages in context ({keptEntries.length})
              </div>
              {summaryTextInContext && summarizedEntryCount > 0 ? (
                <p className="text-xs text-muted" data-testid="context-summary-coverage">
                  Summarized {summarizedEntryCount} of {messageHistory.length} message{messageHistory.length === 1 ? '' : 's'}.
                  {summaryAhead && ' Summarize now covers everything before your latest message; that message and the reply to it stay word for word.'}
                </p>
              ) : null}
              {keptEntries.length > 0 ? keptEntries.map((entry, index) => renderEntry(entry, index)) : emptyState}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}, (prev, next) => {
  // Mounted while closed: skip the per-chunk re-renders until it opens.
  return !prev.isOpen && !next.isOpen
})
