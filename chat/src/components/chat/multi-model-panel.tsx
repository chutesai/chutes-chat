import React from 'react'
import { Check, Trash2, X } from 'lucide-react'
import { shortModelName } from '@/lib/chutes-pricing'
import { useMessageGraphStore, type MultiModelResult, type MultiModelStream } from '@/lib/stores/messageGraphStore'
import { dismissMultiModelResults, discardMultiModelResults, selectMultiModelBranch } from '@/lib/stores/messageOperations'
import { extractThinkingContentCached } from '@/lib/utils/thinkingContent'
import { ChatMarkdown } from './markdown'
import { ThinkingPanel } from './thinking-panel'
import { SmallButton, Spinner, cn } from '../ui'

/**
 * Multi-model compare: the parallel replies side by side while they stream,
 * then the results with "Use this reply" on each. Picking one activates its
 * stored sibling; the others stay as branches (or are discarded).
 */
export function MultiModelPanel() {
  const active = useMessageGraphStore((s) => s.multiModel.active)
  const streams = useMessageGraphStore((s) => s.multiModel.streams)
  const results = useMessageGraphStore((s) => s.multiModel.results)
  const showResults = useMessageGraphStore((s) => s.multiModel.showResults)
  const [busyKey, setBusyKey] = React.useState<string | null>(null)

  if (!showResults && !(active && streams.size > 0)) return null

  const entries: Array<[string, MultiModelStream | MultiModelResult, boolean]> = showResults
    ? [...results.entries()].map(([key, r]) => [key, r, false])
    : [...streams.entries()].map(([key, s]) => [key, s, s.isStreaming])

  const pick = async (key: string) => {
    setBusyKey(key)
    try {
      await selectMultiModelBranch(key)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section
      aria-label={showResults ? 'Compare replies' : 'Generating replies'}
      data-testid="multi-model-panel"
      className="mx-auto w-full max-w-6xl px-4 py-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-fg">
          {showResults ? `Compare ${entries.length} replies` : `Generating ${entries.length} replies…`}
        </h3>
        {showResults ? (
          <div className="flex gap-1">
            <SmallButton variant="ghost" onClick={() => dismissMultiModelResults()} title="Keep every reply as a branch">
              <X className="h-3.5 w-3.5" /> Close
            </SmallButton>
            <SmallButton variant="ghost" onClick={() => void discardMultiModelResults()} title="Delete these replies">
              <Trash2 className="h-3.5 w-3.5" /> Discard all
            </SmallButton>
          </div>
        ) : null}
      </div>
      <div className={cn('grid gap-3', entries.length > 1 ? 'md:grid-cols-2' : '', entries.length > 2 ? 'xl:grid-cols-3' : '')}>
        {entries.map(([key, entry, streaming]) => {
          const { thinkingContent, cleanContent, hasOpenThink } = extractThinkingContentCached(entry.content || '')
          const isError = !showResults && entry.content.startsWith('Error:')
          return (
            <article key={key} data-testid="multi-model-card" className="flex min-h-[8rem] flex-col border border-border bg-elevated">
              <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
                <span className="min-w-0 text-xs font-medium text-muted [overflow-wrap:anywhere]" title={entry.modelId}>{shortModelName(entry.modelId)}</span>
                {streaming ? <Spinner className="h-3 w-3" /> : null}
              </header>
              <div className="max-h-96 flex-1 overflow-y-auto px-3 py-2">
                {thinkingContent || hasOpenThink ? <ThinkingPanel thinking={thinkingContent} live={streaming && hasOpenThink} /> : null}
                {isError ? (
                  <p className="text-sm text-danger">{entry.content.replace(/^Error:\s*/, '')}</p>
                ) : cleanContent ? (
                  <ChatMarkdown content={cleanContent} streaming={streaming} />
                ) : (
                  <p className="text-sm text-muted">{streaming ? 'Waiting for the first words…' : 'No reply.'}</p>
                )}
              </div>
              {showResults ? (
                <footer className="border-t border-border px-3 py-2">
                  <SmallButton
                    variant="primary"
                    className="w-full"
                    disabled={busyKey !== null}
                    onClick={() => void pick(key)}
                  >
                    {busyKey === key ? <Spinner className="h-3.5 w-3.5 border-action-fg/30 border-t-action-fg" /> : <Check className="h-3.5 w-3.5" />}
                    Use this reply
                  </SmallButton>
                </footer>
              ) : null}
            </article>
          )
        })}
      </div>
    </section>
  )
}
