import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useIsStreaming, useMessage, useNodeSiblings, type MessageNode } from '@/lib/stores/messageGraphStore'
import { useSiblingLoader } from '@/lib/hooks/useSiblingLoader'
import { setBranchSwitchAnchor } from '@/lib/utils/branchSwitchAnchor'

/**
 * Branch navigation for one message: `< 2 / 3 >` between the versions at
 * that point (rerolls, edits saved as branches, multi-model replies), and a
 * horizontal swipe on touch screens. Loads the siblings the graph doesn't
 * have yet (batched), and records a scroll anchor so the list keeps the
 * switched row in place.
 */
export interface BranchNavigation {
  siblings: MessageNode[]
  index: number
  total: number
  disabled: boolean
  go: (delta: number) => void
}

function recordAnchor(fromId: string, toId: string) {
  if (typeof document === 'undefined') return
  const row = document.querySelector(`[data-message-id="${CSS.escape(fromId)}"]`)
  if (row) setBranchSwitchAnchor({ messageId: toId, viewportTop: row.getBoundingClientRect().top })
}

export function useBranchNavigation(
  messageId: string,
  onSwitchBranch: (messageId: string) => void | Promise<void>,
): BranchNavigation {
  const message = useMessage(messageId)
  const mayHaveSiblings = Boolean(message?.has_siblings || message?.is_fork)
  useSiblingLoader(mayHaveSiblings ? messageId : '', mayHaveSiblings)
  const siblings = useNodeSiblings(messageId)
  const isStreaming = useIsStreaming()
  const index = siblings.findIndex((s) => s.id === messageId)
  return {
    siblings,
    index,
    total: siblings.length,
    disabled: isStreaming,
    go: (delta: number) => {
      const target = siblings[index + delta]
      if (!target || isStreaming) return
      recordAnchor(messageId, target.id)
      void onSwitchBranch(target.id)
    },
  }
}

export function BranchNavigator({ nav }: { nav: BranchNavigation }) {
  if (nav.total <= 1 || nav.index === -1) return null
  return (
    <div className="inline-flex items-center gap-0.5 font-mono text-[11px] text-muted" data-testid="branch-navigator">
      <button
        type="button"
        aria-label="Previous version"
        disabled={nav.index === 0 || nav.disabled}
        onClick={() => nav.go(-1)}
        className="p-0.5 hover:bg-surface hover:text-fg disabled:opacity-30"
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <span className="tabular-nums" aria-live="polite">{nav.index + 1} / {nav.total}</span>
      <button
        type="button"
        aria-label="Next version"
        disabled={nav.index === nav.total - 1 || nav.disabled}
        onClick={() => nav.go(1)}
        className="p-0.5 hover:bg-surface hover:text-fg disabled:opacity-30"
      >
        <ChevronRight className="h-4 w-4" />
      </button>
    </div>
  )
}

/** Touch handlers: a horizontal swipe switches versions; vertical scrolling is left alone. */
export function useSwipeHandlers(nav: BranchNavigation) {
  const start = React.useRef<{ x: number; y: number } | null>(null)
  if (nav.total <= 1 || nav.index === -1) return undefined
  return {
    onTouchStart: (e: React.TouchEvent) => {
      const t = e.touches[0]
      start.current = t ? { x: t.clientX, y: t.clientY } : null
    },
    onTouchEnd: (e: React.TouchEvent) => {
      const origin = start.current
      start.current = null
      const t = e.changedTouches[0]
      if (!origin || !t) return
      const dx = t.clientX - origin.x
      const dy = t.clientY - origin.y
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return
      nav.go(dx < 0 ? 1 : -1)
    },
  }
}
