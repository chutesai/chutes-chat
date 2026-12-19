import React from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown } from 'lucide-react'
import {
  useActiveBranchMessageIds,
  useMessageGraphStore,
  useStreamingTick,
} from '@/lib/stores/messageGraphStore'
import { consumeBranchSwitchAnchor } from '@/lib/utils/branchSwitchAnchor'
import { settleVirtualRowSize } from '@/lib/utils/chatVirtualizer'
import { isPinnedToBottom, shouldFollowContainerResize, type ContainerSize } from '@/lib/utils/containerResizeFollow'
import { ChatMessage, type ChatMessageProps } from './chat-message'
import { MultiModelPanel } from './multi-model-panel'
import type { ConversationActions } from './types'
import { cn } from '../ui'

/** Pixels from the bottom that still count as "following the latest message". */
const FOLLOW_ZONE_PX = 80
/**
 * After a branch switch the anchor owns the viewport for this long: no
 * follow-to-bottom, and no virtualizer scroll compensation for the swapped
 * rows, so the switched message stays where the user clicked it.
 */
const BRANCH_SWITCH_SETTLE_MS = 1000
/** The swapped row's real measurement can land a frame or two late: re-pin this many frames. */
const BRANCH_SWITCH_PIN_FRAMES = 8

export interface ChatMessageListProps {
  chatId: string
  actions: ConversationActions
  editingMessageId: string | null
  onStartEdit: (messageId: string) => void
  onCancelEdit: () => void
  onSaveEdit: ChatMessageProps['onSaveEdit']
  selectionMode: boolean
  onStartSelection?: (messageId: string) => void
  onRetryContent?: (messageId: string) => void
  onContextEventClick?: () => void
  hideTrimNotices?: boolean
  expandReasoning?: boolean
  actionsSide?: 'left' | 'right'
  autoScroll?: boolean
  /** Width class for the message column (Appearance: message width). */
  widthClassName?: string
  /** Rendered when the chat has no messages. */
  emptyState?: React.ReactNode
}

/**
 * The list view: the active branch, virtualized (@tanstack/react-virtual),
 * following the newest message while it streams unless the user scrolled
 * up, keeping a switched branch's row in place, and lazy-loading message
 * bodies the metadata-first tree load left empty.
 */
export function ChatMessageList({
  chatId,
  actions,
  editingMessageId,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  selectionMode,
  onStartSelection,
  onRetryContent,
  onContextEventClick,
  hideTrimNotices,
  expandReasoning,
  actionsSide,
  autoScroll = true,
  widthClassName = 'max-w-3xl',
  emptyState,
}: ChatMessageListProps) {
  const ids = useActiveBranchMessageIds()
  const streamingTick = useStreamingTick()
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const graphVersion = useMessageGraphStore((s) => s.graphVersion)
  const showMultiModel = useMessageGraphStore((s) => s.multiModel.showResults || (s.multiModel.active && s.multiModel.streams.size > 0))
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const followRef = React.useRef(true)
  const [showJump, setShowJump] = React.useState(false)
  const containerSizeRef = React.useRef<ContainerSize | null>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const settleRef = React.useRef<{ messageId: string; until: number } | null>(null)
  const isSettlingBranchSwitch = React.useCallback(() => {
    const settle = settleRef.current
    return Boolean(settle && Date.now() < settle.until)
  }, [])

  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 140,
    overscan: 6,
    getItemKey: (index) => ids[index] ?? index,
  })
  const virtualizerRef = React.useRef(virtualizer)
  virtualizerRef.current = virtualizer

  const scrollToBottom = React.useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [])

  // Opening a chat lands on the newest message.
  React.useLayoutEffect(() => {
    followRef.current = true
    setShowJump(false)
    if (ids.length > 0) virtualizerRef.current.scrollToIndex(ids.length - 1, { align: 'end' })
    const raf = requestAnimationFrame(scrollToBottom)
    return () => cancelAnimationFrame(raf)
    // Only on chat change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId])

  // Keep the switched branch's row where the user clicked it (the
  // branch-switch pin): re-apply the anchor for several frames, because the
  // swapped row enters the virtualizer at its estimated height and its real
  // measurement (plus the scroll compensation that triggers) lands a frame
  // or two later; and for the settle window, keep the virtualizer from
  // compensating size changes of the swapped rows (at/below the anchor) and
  // the follow effects from scrolling to a stale bottom.
  React.useLayoutEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const anchor = consumeBranchSwitchAnchor(container)
    if (!anchor) return
    settleRef.current = { messageId: anchor.messageId, until: Date.now() + BRANCH_SWITCH_SETTLE_MS }
    const virtualizerInstance = virtualizerRef.current
    const anchorIndex = ids.indexOf(anchor.messageId)
    virtualizerInstance.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
      (anchorIndex === -1 || item.index < anchorIndex) && item.start < instance.scrollOffset!
    const restore = setTimeout(() => {
      if (virtualizerRef.current === virtualizerInstance) virtualizerInstance.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }, BRANCH_SWITCH_SETTLE_MS)

    let cancelled = false
    let frames = 0
    const pin = () => {
      if (cancelled) return
      const el = scrollRef.current
      const row = el?.querySelector(`[data-message-id="${CSS.escape(anchor.messageId)}"]`)
      if (el && row) {
        const delta = row.getBoundingClientRect().top - anchor.viewportTop
        if (Math.abs(delta) >= 1) el.scrollTop += delta
      }
      if (frames++ < BRANCH_SWITCH_PIN_FRAMES) requestAnimationFrame(pin)
    }
    pin()
    return () => {
      cancelled = true
      clearTimeout(restore)
    }
  }, [ids, structuralVersion])

  // Follow new rows and streaming content while pinned to the bottom.
  React.useEffect(() => {
    if (!autoScroll || !followRef.current || isSettlingBranchSwitch()) return
    const raf = requestAnimationFrame(() => {
      const lastIndex = ids.length - 1
      if (lastIndex >= 0) {
        const lastRow = scrollRef.current?.querySelector<HTMLElement>(`[data-index="${lastIndex}"]`)
        settleVirtualRowSize(virtualizerRef.current, lastRow, lastIndex)
      }
      scrollToBottom()
    })
    return () => cancelAnimationFrame(raf)
  }, [ids.length, streamingTick, showMultiModel, autoScroll, scrollToBottom, isSettlingBranchSwitch])

  // ...and follow the content growing after that: the last row's real
  // height lands after the scroll above (the virtualizer re-renders the
  // total height a frame later), and a reply's final render can add whole
  // screens at once (the smoothed reveal lags the stream, then the full
  // text is written in one go). Without this the view stops short of the end
  // of a long reply.
  const hasRows = ids.length > 0 || showMultiModel
  React.useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!autoScroll || !followRef.current || isSettlingBranchSwitch()) return
      scrollToBottom()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [hasRows, autoScroll, scrollToBottom, isSettlingBranchSwitch])

  // A container resize (composer growing, keyboard) keeps following only
  // when the view was at the bottom.
  React.useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const previous = containerSizeRef.current
      containerSizeRef.current = { width: el.clientWidth, height: el.clientHeight }
      if (!autoScroll || !followRef.current || isSettlingBranchSwitch()) return
      if (shouldFollowContainerResize(previous, el, !isPinnedToBottom(el))) scrollToBottom()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [autoScroll, scrollToBottom, isSettlingBranchSwitch])

  // Only the user scrolling away stops the follow. Scroll events also come
  // from the virtualizer compensating a row's measurement and from content
  // landing before the follow catches up; read as "the user left the bottom",
  // those would strand the view above the end of a long reply.
  const userScrollUntilRef = React.useRef(0)
  const markUserScroll = () => {
    userScrollUntilRef.current = Date.now() + 500
  }
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance <= FOLLOW_ZONE_PX) followRef.current = true
    else if (Date.now() < userScrollUntilRef.current) followRef.current = false
    setShowJump(distance > FOLLOW_ZONE_PX * 4)
  }

  // Lazy-load bodies the metadata-first tree load left empty.
  React.useEffect(() => {
    const nodes = useMessageGraphStore.getState().nodes
    const unloaded = ids.filter((id) => nodes.get(id)?.contentLoaded === false)
    if (unloaded.length === 0) return
    void import('@/lib/stores/messageOperations')
      .then((ops) => ops.loadVisibleNodeContent(unloaded))
      .catch((err) => console.warn('loadVisibleNodeContent failed:', err))
  }, [ids, structuralVersion])

  // One context pill per conversation view (no duplicate "summarized"
  // badges): only the newest context event on the active path renders. Older
  // replies keep their own events (and show them again when a branch makes
  // them the newest).
  const latestContextEventId = React.useMemo(() => {
    void graphVersion
    const nodes = useMessageGraphStore.getState().nodes
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      if (nodes.get(ids[i])?.message.context_event) return ids[i]
    }
    return null
  }, [ids, graphVersion])

  // Scroll to a requested message (search result, library link) and flash it.
  const scrollTarget = useMessageGraphStore((s) => s.scrollTarget)
  const [highlightId, setHighlightId] = React.useState<string | null>(null)
  const handledScrollNonce = React.useRef(0)
  React.useEffect(() => {
    if (!scrollTarget || scrollTarget.nonce === handledScrollNonce.current) return
    const index = ids.indexOf(scrollTarget.messageId)
    if (index === -1) return
    handledScrollNonce.current = scrollTarget.nonce
    followRef.current = false
    virtualizerRef.current.scrollToIndex(index, { align: 'center' })
    // Rows measure after the first jump: settle on the real position.
    let frames = 0
    const settle = () => {
      const row = scrollRef.current?.querySelector(`[data-message-id="${CSS.escape(scrollTarget.messageId)}"]`)
      if (!row || frames++ < 3) virtualizerRef.current.scrollToIndex(index, { align: 'center' })
      if (frames < 6) requestAnimationFrame(settle)
    }
    requestAnimationFrame(settle)
    setHighlightId(scrollTarget.messageId)
  }, [scrollTarget, ids])
  React.useEffect(() => {
    if (!highlightId) return
    const timer = setTimeout(() => setHighlightId(null), 2500)
    return () => clearTimeout(timer)
  }, [highlightId])

  const items = virtualizer.getVirtualItems()

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={markUserScroll}
        onTouchMove={markUserScroll}
        onPointerDown={markUserScroll}
        onKeyDown={markUserScroll}
        className="h-full overflow-y-auto"
        data-testid="chat-message-list"
        role="log"
        aria-label="Conversation"
      >
        {ids.length === 0 && !showMultiModel ? (
          <div className="flex h-full items-center justify-center p-6">{emptyState}</div>
        ) : (
          <div ref={contentRef}>
            <div className={cn('relative mx-auto w-full', widthClassName)} style={{ height: virtualizer.getTotalSize() }}>
              {items.map((item) => {
                const id = ids[item.index]
                if (!id) return null
                return (
                  <div
                    key={item.key}
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    // Each row is its own stacking context (transform): a row
                    // with an open actions menu is raised so the menu isn't
                    // painted under the rows after it.
                    className={cn(
                      'absolute left-0 top-0 w-full has-[[role=menu]]:z-20',
                      highlightId === id && 'bg-accent/10 ring-1 ring-accent/50 transition-colors',
                    )}
                    data-highlighted={highlightId === id ? 'true' : undefined}
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    <ChatMessage
                      messageId={id}
                      actions={actions}
                      orderedIds={ids}
                      isEditing={editingMessageId === id}
                      onStartEdit={onStartEdit}
                      onCancelEdit={onCancelEdit}
                      onSaveEdit={onSaveEdit}
                      selectionMode={selectionMode}
                      onStartSelection={onStartSelection}
                      onRetryContent={onRetryContent}
                      onContextEventClick={onContextEventClick}
                      showContextNotice={id === latestContextEventId}
                      hideTrimNotices={hideTrimNotices}
                      expandReasoning={expandReasoning}
                      actionsSide={actionsSide}
                    />
                  </div>
                )
              })}
            </div>
            <MultiModelPanel />
            <div className="h-4" />
          </div>
        )}
      </div>
      {showJump ? (
        <button
          type="button"
          aria-label="Jump to latest"
          onClick={() => {
            followRef.current = true
            setShowJump(false)
            scrollToBottom()
          }}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 border border-boundary bg-elevated p-2 text-fg hover:bg-surface"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  )
}
