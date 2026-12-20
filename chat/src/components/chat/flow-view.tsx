import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRightLeft,
  ChevronDown,
  GitBranch,
  GitFork,
  Pencil,
  RefreshCw,
  Sparkles,
  StepForward,
  Trash2,
} from 'lucide-react'
import { shortModelName } from '@/lib/chutes-pricing'
import { useBatchSiblingLoader } from '@/lib/hooks/useSiblingLoader'
import {
  useActiveBranchMessageIds,
  useIsContentFailed,
  useIsStreaming,
  useIsStreamingNode,
  useMessage,
  useMessageGraphStore,
  useNodeSiblings,
  useStreamingTick,
  type MessageNode,
} from '@/lib/stores/messageGraphStore'
import { loadVisibleNodeContent, retryFailedNodeContent } from '@/lib/stores/messageOperations'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import type { Message } from '@/lib/types'
import { getActivePath, getSiblingIds } from '@/lib/utils/messageGraph'
import { extractThinkingContentCached } from '@/lib/utils/thinkingContent'
import { describeExtras, hasMessageExtras } from '@/lib/message-payload'
import { MessageExtrasView } from './message-extras'
import { ChatMarkdown } from './markdown'
import { MultiModelPanel } from './multi-model-panel'
import { ThinkingPanel } from './thinking-panel'
import type { ConversationActions } from './types'
import { IconButton, SmallButton, Spinner, cn, menuPanelClass } from '../ui'

/**
 * Flow view: the active path as a vertical flow of message nodes; at every
 * point with alternatives, a horizontal row of compact branch cards (click
 * one to switch to it).
 */

// Window very long chats: render the newest N messages, page older ones in.
const FLOW_WINDOW_INITIAL = 60
const FLOW_WINDOW_INCREMENT = 60
// Distance from the bottom (px) within which new content keeps following.
const FOLLOW_THRESHOLD_PX = 120

/**
 * For every branch point on the active path: each sibling id → the index of
 * the active sibling, plus the sibling count (so a consumer can tell a leaf
 * switch from an unrelated structural bump and only repair stale entries).
 */
export function buildVisibleFocusedBranchUpdates(
  nodes: Map<string, MessageNode>,
  activeLeafId: string | null,
): Map<string, { activeIndex: number; siblingCount: number }> {
  const updates = new Map<string, { activeIndex: number; siblingCount: number }>()
  for (const msgId of getActivePath(nodes, activeLeafId)) {
    const siblings = getSiblingIds(nodes, msgId)
    if (siblings.length <= 1) continue
    const activeIndex = siblings.indexOf(msgId)
    if (activeIndex < 0) continue
    for (const sid of siblings) updates.set(sid, { activeIndex, siblingCount: siblings.length })
  }
  return updates
}

function senderLabel(message: Pick<Message, 'sender' | 'model'>): string {
  return message.sender === 'user' ? 'You' : shortModelName(message.model)
}

function previewOf(content: string, max = 220): string {
  const { cleanContent } = extractThinkingContentCached(content || '')
  const flat = cleanContent.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

type FlowViewProps = ConversationActions & { chatId: string }

// ---------------------------------------------------------------------------
// Continue menu (API continue vs. an ephemeral "continue" prompt)
// ---------------------------------------------------------------------------

function ContinueMenu({ messageId, onContinue, disabled }: {
  messageId: string
  onContinue: ConversationActions['onContinue']
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])
  const choose = (mode: 'api' | 'prompt') => {
    setOpen(false)
    void onContinue(messageId, mode)
  }
  return (
    <div ref={ref} className="relative">
      <IconButton
        label="Continue response"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        <StepForward className="h-4 w-4" strokeWidth={1.75} />
      </IconButton>
      {open ? (
        <div role="menu" className={cn('absolute right-0 top-9 z-20 w-56 p-1 text-sm', menuPanelClass)}>
          <button role="menuitem" type="button" className="block w-full px-2 py-1.5 text-left hover:bg-surface" onClick={() => choose('api')}>
            Continue (API)
            <span className="block text-xs text-muted">The model picks up mid-reply.</span>
          </button>
          <button role="menuitem" type="button" className="block w-full px-2 py-1.5 text-left hover:bg-surface" onClick={() => choose('prompt')}>
            Continue (prompt)
            <span className="block text-xs text-muted">Asks the model to keep going.</span>
          </button>
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Branch row: compact cards for every sibling at one point
// ---------------------------------------------------------------------------

const BranchCard = memo(function BranchCard({ messageId, index, isActive, isFocused, busy, actions }: {
  messageId: string
  index: number
  isActive: boolean
  isFocused: boolean
  busy: boolean
  actions: ConversationActions
}) {
  const message = useMessage(messageId)
  const contentLoaded = useMessageGraphStore((s) => s.nodes.get(messageId)?.contentLoaded)
  const isLeaf = useMessageGraphStore((s) => {
    const node = s.nodes.get(messageId)
    return !!node && !node.childIds.some((c) => s.nodes.has(c)) && !node.message.has_children
  })
  const failed = useIsContentFailed(messageId)
  if (!message) return null
  const preview = previewOf(message.content) || describeExtras(message)
  const isAssistant = message.sender === 'assistant'
  return (
    <div
      data-testid="branch-card"
      data-message-id={messageId}
      data-active={isActive ? 'true' : 'false'}
      className={cn(
        'flex w-64 shrink-0 flex-col border bg-elevated text-left',
        isActive ? 'border-fg shadow-[inset_0_2px_0_rgb(var(--rgb-copper))]' : 'border-border hover:border-boundary',
        isFocused && !isActive && 'border-boundary',
      )}
    >
      <button
        type="button"
        aria-label={`${isActive ? 'Current branch' : 'Switch to branch'} ${index + 1}`}
        aria-current={isActive ? 'true' : undefined}
        disabled={busy || isActive}
        onClick={() => void actions.onSwitchBranch(messageId)}
        className="flex flex-1 flex-col gap-1 px-3 pt-2 text-left disabled:cursor-default"
      >
        <span className="flex items-center justify-between gap-2 font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted">
          <span className={cn('truncate font-medium', isAssistant && 'text-copper')} title={message.model}>{senderLabel(message)}</span>
          <span>#{index + 1}{isActive ? ' · current' : ''}</span>
        </span>
        <span className="line-clamp-4 text-sm text-reading">
          {contentLoaded === false
            ? (failed ? 'Couldn’t load this message.' : 'Loading…')
            : preview || <em className="text-muted">Empty</em>}
        </span>
      </button>
      <div className="flex items-center justify-end gap-0.5 px-1.5 pb-1.5">
        {isAssistant ? (
          <>
            <IconButton label="Regenerate" disabled={busy} onClick={() => void actions.onReroll(messageId)}>
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
            </IconButton>
            {isLeaf ? (
              <IconButton label="Continue response" disabled={busy} onClick={() => void actions.onContinue(messageId, 'api')}>
                <StepForward className="h-3.5 w-3.5" strokeWidth={1.75} />
              </IconButton>
            ) : null}
          </>
        ) : (
          <IconButton label="Generate response" disabled={busy} onClick={() => void actions.onReroll(messageId)}>
            <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
          </IconButton>
        )}
        {actions.onFork ? (
          <IconButton label="Fork from here" disabled={busy} onClick={() => void actions.onFork?.(messageId)}>
            <GitFork className="h-3.5 w-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        <IconButton label="Delete branch" disabled={busy} onClick={() => void actions.onDelete(messageId)}>
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
        </IconButton>
      </div>
    </div>
  )
})

function SiblingDeleteMenu({ messageId, index, count, onDeleteSiblings, disabled }: {
  messageId: string
  index: number
  count: number
  onDeleteSiblings: ConversationActions['onDeleteSiblings']
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])
  const run = (direction: 'left' | 'right' | 'all') => {
    setOpen(false)
    void onDeleteSiblings(messageId, direction)
  }
  return (
    <div ref={ref} className="relative">
      <SmallButton variant="ghost" className="px-2 py-1 text-xs" disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} /> Delete branches <ChevronDown className="h-3 w-3" strokeWidth={1.75} />
      </SmallButton>
      {open ? (
        <div role="menu" className={cn('absolute right-0 top-8 z-20 w-52 p-1 text-sm', menuPanelClass)}>
          <button role="menuitem" type="button" disabled={index === 0} className="block w-full px-2 py-1.5 text-left hover:bg-surface disabled:opacity-40" onClick={() => run('left')}>
            Delete older branches
          </button>
          <button role="menuitem" type="button" disabled={index >= count - 1} className="block w-full px-2 py-1.5 text-left hover:bg-surface disabled:opacity-40" onClick={() => run('right')}>
            Delete newer branches
          </button>
          <button role="menuitem" type="button" className="block w-full px-2 py-1.5 text-left hover:bg-surface" onClick={() => run('all')}>
            Delete all other branches
          </button>
        </div>
      ) : null}
    </div>
  )
}

const BranchRow = memo(function BranchRow({ activeId, siblings, busy, actions }: {
  activeId: string
  siblings: MessageNode[]
  busy: boolean
  actions: ConversationActions
}) {
  const activeIndex = siblings.findIndex((n) => n.id === activeId)
  const focusedIndex = useMessageGraphStore((s) => s.focusedBranches.get(activeId) ?? activeIndex)
  return (
    <div className="mb-2 border border-dashed border-boundary/60 p-2" data-testid="branch-row">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <span className="eyebrow flex items-center gap-1.5" data-testid="branch-count">
          <GitBranch className="h-3.5 w-3.5" strokeWidth={1.75} />
          {siblings.length} Branches
        </span>
        <div className="flex items-center gap-1">
          <SmallButton variant="ghost" className="px-2 py-1 text-xs" onClick={() => actions.onViewHistory(activeId)} title="View all branches">
            <ArrowRightLeft className="h-3.5 w-3.5" strokeWidth={1.75} /> All versions
          </SmallButton>
          <SiblingDeleteMenu
            messageId={activeId}
            index={activeIndex}
            count={siblings.length}
            onDeleteSiblings={actions.onDeleteSiblings}
            disabled={busy}
          />
        </div>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {siblings.map((sibling, index) => (
          <BranchCard
            key={sibling.id}
            messageId={sibling.id}
            index={index}
            isActive={sibling.id === activeId}
            isFocused={index === focusedIndex}
            busy={busy}
            actions={actions}
          />
        ))}
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------------
// Flow node: one message of the active path
// ---------------------------------------------------------------------------

const FlowNode = memo(function FlowNode({ messageId, busy, expandReasoning, actions }: {
  messageId: string
  busy: boolean
  expandReasoning: boolean
  actions: ConversationActions
}) {
  const message = useMessage(messageId)
  const isStreaming = useIsStreamingNode(messageId)
  const failed = useIsContentFailed(messageId)
  const contentLoaded = useMessageGraphStore((s) => s.nodes.get(messageId)?.contentLoaded)
  const isLeaf = useMessageGraphStore((s) => {
    const node = s.nodes.get(messageId)
    return !!node && !node.childIds.some((c) => s.nodes.has(c)) && !node.message.has_children
  })
  const siblings = useNodeSiblings(message?.has_siblings || message?.is_fork ? messageId : '')
  if (!message) return null

  const isAssistant = message.sender === 'assistant'
  const { thinkingContent, cleanContent, hasOpenThink } = extractThinkingContentCached(message.content || '')

  return (
    <div className="relative pl-6" data-message-id={messageId} data-testid="flow-node">
      <span
        aria-hidden="true"
        className={cn(
          'absolute left-0 top-3.5 h-[11px] w-[11px] border',
          isAssistant ? 'border-copper bg-copper' : 'border-fg bg-bg',
          isStreaming && 'animate-pulse',
        )}
      />
      {siblings.length > 1 ? (
        <BranchRow activeId={messageId} siblings={siblings} busy={busy} actions={actions} />
      ) : null}
      <article className={cn('border px-4 py-3', isAssistant ? 'border-border bg-bg text-reading' : 'border-border bg-surface text-fg')}>
        <header className="mb-1.5 flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 font-mono text-[11px] uppercase tracking-[0.06em] text-muted">
            <span className={cn('truncate font-medium', isAssistant && 'text-copper')} title={message.model}>{senderLabel(message)}</span>
            {siblings.length > 1 ? (
              <span className="text-muted/80">· branch {siblings.findIndex((s) => s.id === messageId) + 1} of {siblings.length}</span>
            ) : null}
            {message.isEdited ? <span className="text-muted/80">· edited</span> : null}
            {isStreaming ? <Spinner className="h-3 w-3" /> : null}
          </span>
          <div className="flex items-center gap-0.5">
            {isAssistant ? (
              <>
                <IconButton label="Regenerate" disabled={busy} onClick={() => void actions.onReroll(messageId)}>
                  <RefreshCw className="h-4 w-4" strokeWidth={1.75} />
                </IconButton>
                {isLeaf ? <ContinueMenu messageId={messageId} onContinue={actions.onContinue} disabled={busy} /> : null}
              </>
            ) : (
              <IconButton label="Generate response" disabled={busy} onClick={() => void actions.onReroll(messageId)}>
                <Sparkles className="h-4 w-4" strokeWidth={1.75} />
              </IconButton>
            )}
            {actions.onEdit ? (
              <IconButton label="Edit message" disabled={busy} onClick={() => actions.onEdit?.(messageId)}>
                <Pencil className="h-4 w-4" strokeWidth={1.75} />
              </IconButton>
            ) : null}
            {message.has_siblings || message.is_fork ? (
              <IconButton label="View all branches" onClick={() => actions.onViewHistory(messageId)}>
                <GitBranch className="h-4 w-4" strokeWidth={1.75} />
              </IconButton>
            ) : null}
            {actions.onFork ? (
              <IconButton label="Fork from here" disabled={busy} onClick={() => void actions.onFork?.(messageId)}>
                <GitFork className="h-4 w-4" strokeWidth={1.75} />
              </IconButton>
            ) : null}
            <IconButton label="Delete message" disabled={busy} onClick={() => void actions.onDelete(messageId)}>
              <Trash2 className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
          </div>
        </header>
        {contentLoaded === false ? (
          failed ? (
            <div className="flex items-center gap-2 text-sm text-danger">
              Couldn’t load this message.
              <SmallButton className="px-2 py-0.5 text-xs" onClick={() => void retryFailedNodeContent([messageId])}>Retry</SmallButton>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-sm text-muted"><Spinner className="h-3 w-3" /> Loading…</div>
          )
        ) : (
          <>
            <MessageExtrasView extras={message} position="before" />
            {isAssistant && (thinkingContent || hasOpenThink) ? (
              <ThinkingPanel thinking={thinkingContent} live={isStreaming && hasOpenThink} defaultOpen={expandReasoning} />
            ) : null}
            {cleanContent ? (
              isAssistant
                ? <ChatMarkdown content={cleanContent} streaming={isStreaming} />
                : <p className="chat-prose whitespace-pre-wrap">{cleanContent}</p>
            ) : isStreaming ? (
              <p className="text-sm text-muted">{hasOpenThink ? 'Thinking…' : 'Generating…'}</p>
            ) : hasMessageExtras(message) ? null : (
              <p className="text-sm italic text-muted">Empty message</p>
            )}
            <MessageExtrasView extras={message} position="after" />
          </>
        )}
      </article>
    </div>
  )
})

// ---------------------------------------------------------------------------
// FlowView
// ---------------------------------------------------------------------------

export function FlowView({ chatId, ...actionProps }: FlowViewProps) {
  const messageIds = useActiveBranchMessageIds()
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const activeLeafId = useMessageGraphStore((s) => s.activeLeafId)
  const setFocusedBranches = useMessageGraphStore((s) => s.setFocusedBranches)
  const streamingTick = useStreamingTick()
  const isBusy = useIsStreaming()
  const uiSettings = usePreferencesStore((s) => s.chatUISettings)

  // Stable actions object so memoized rows don't re-render on parent renders.
  const actionsRef = useRef(actionProps)
  actionsRef.current = actionProps
  const actions = useMemo<ConversationActions>(() => ({
    onReroll: (id) => actionsRef.current.onReroll(id),
    onContinue: (id, mode) => actionsRef.current.onContinue(id, mode),
    onDelete: (id) => actionsRef.current.onDelete(id),
    onDeleteSiblings: (id, dir) => actionsRef.current.onDeleteSiblings(id, dir),
    onSwitchBranch: (id) => actionsRef.current.onSwitchBranch(id),
    onViewHistory: (id) => actionsRef.current.onViewHistory(id),
    onFork: actionProps.onFork ? (id) => actionsRef.current.onFork?.(id) : undefined,
    onEdit: actionProps.onEdit ? (id) => actionsRef.current.onEdit?.(id) : undefined,
  }), [Boolean(actionProps.onEdit), Boolean(actionProps.onFork)]) // eslint-disable-line react-hooks/exhaustive-deps

  const [visibleCount, setVisibleCount] = useState(FLOW_WINDOW_INITIAL)
  useEffect(() => {
    setVisibleCount(FLOW_WINDOW_INITIAL)
  }, [chatId])
  const windowedIds = useMemo(
    () => (messageIds.length > visibleCount ? messageIds.slice(messageIds.length - visibleCount) : messageIds),
    [messageIds, visibleCount],
  )
  const hiddenOlderCount = messageIds.length - windowedIds.length

  // Sibling loading keys on the structural flags (has_siblings / is_fork).
  const windowedMessages = useMemo(() => {
    void structuralVersion
    const nodes = useMessageGraphStore.getState().nodes
    return windowedIds.map((id) => nodes.get(id)?.message).filter((m): m is Message => !!m)
  }, [windowedIds, structuralVersion])
  useBatchSiblingLoader(windowedMessages, chatId)

  // Lazy content: skeleton nodes (metadata-first tree load) on the path or
  // among the windowed branch points' siblings.
  useEffect(() => {
    const nodes = useMessageGraphStore.getState().nodes
    const unloaded = new Set<string>()
    for (const id of windowedIds) {
      for (const sid of getSiblingIds(nodes, id)) {
        if (nodes.get(sid)?.contentLoaded === false) unloaded.add(sid)
      }
    }
    if (unloaded.size === 0) return
    loadVisibleNodeContent([...unloaded]).catch((err) => console.warn('[flow-view] loadVisibleNodeContent failed:', err))
  }, [windowedIds, structuralVersion])

  // Focused branch per sibling: reset to the active card on a leaf switch,
  // otherwise repair only missing or out-of-range entries.
  const lastLeafRef = useRef<string | null>(null)
  useEffect(() => {
    const updates = buildVisibleFocusedBranchUpdates(useMessageGraphStore.getState().nodes, activeLeafId)
    const leafChanged = lastLeafRef.current !== activeLeafId
    lastLeafRef.current = activeLeafId
    setFocusedBranches((prev) => {
      const next = new Map<string, number>()
      for (const [id, { activeIndex, siblingCount }] of updates) {
        const previous = prev.get(id)
        next.set(id, !leafChanged && previous !== undefined && previous >= 0 && previous < siblingCount ? previous : activeIndex)
      }
      if (next.size === prev.size && [...next].every(([k, v]) => prev.get(k) === v)) return prev
      return next
    })
  }, [structuralVersion, activeLeafId, setFocusedBranches])

  // Auto-follow: stick to the bottom while the user is near it.
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX
  }, [])
  useEffect(() => {
    followRef.current = true
  }, [chatId])
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || uiSettings.disable_auto_scroll || !followRef.current) return
    el.scrollTop = el.scrollHeight
  }, [messageIds, streamingTick, uiSettings.disable_auto_scroll])

  return (
    <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto" data-testid="flow-view">
      <div className="mx-auto w-full max-w-3xl px-4 py-6">
        {hiddenOlderCount > 0 ? (
          <div className="mb-4 flex justify-center">
            <SmallButton onClick={() => setVisibleCount((c) => c + FLOW_WINDOW_INCREMENT)}>
              Load older ({hiddenOlderCount} more)
            </SmallButton>
          </div>
        ) : null}
        {messageIds.length === 0 ? (
          <p className="py-16 text-center text-sm text-muted">No messages yet.</p>
        ) : (
          <div className="relative flex flex-col gap-4">
            <span aria-hidden="true" className="absolute bottom-2 left-[5px] top-2 w-px bg-border" />
            {windowedIds.map((id) => (
              <FlowNode
                key={id}
                messageId={id}
                busy={isBusy}
                expandReasoning={uiSettings.expand_reasoning}
                actions={actions}
              />
            ))}
          </div>
        )}
      </div>
      <MultiModelPanel />
    </div>
  )
}

export default FlowView
