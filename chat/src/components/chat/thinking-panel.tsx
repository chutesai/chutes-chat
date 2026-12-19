import React from 'react'
import { Brain, ChevronDown, ChevronRight } from 'lucide-react'

/**
 * Collapsible reasoning (`<think>…</think>`) panel. While the model is still
 * reasoning (`live`), it shows a "Thinking…" header and stays open unless
 * the user collapsed it.
 */
export function ThinkingPanel({ thinking, live = false, defaultOpen = false }: {
  thinking: string
  /** The message is streaming and the think block is still open. */
  live?: boolean
  defaultOpen?: boolean
}) {
  const [userOpen, setUserOpen] = React.useState<boolean | null>(null)
  const open = userOpen ?? (defaultOpen || live)
  const panelId = React.useId()
  if (!thinking && !live) return null
  return (
    <div className="mb-3 border-l-2 border-border" data-testid="thinking-panel">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setUserOpen(!open)}
        className="flex w-full items-center gap-1.5 px-3 py-1 text-left font-mono text-[11px] uppercase tracking-[0.08em] text-muted hover:text-fg"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} /> : <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.75} />}
        <Brain className={live ? 'h-3.5 w-3.5 animate-pulse text-copper' : 'h-3.5 w-3.5'} strokeWidth={1.75} />
        <span>{live ? 'Thinking…' : 'Reasoning'}</span>
      </button>
      {open ? (
        <div id={panelId} className="max-h-80 overflow-y-auto whitespace-pre-wrap px-3 pb-2 pt-1 text-[13px] leading-relaxed text-muted">
          {thinking || '…'}
        </div>
      ) : null}
    </div>
  )
}
