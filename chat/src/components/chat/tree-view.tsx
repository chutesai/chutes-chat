import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  GitFork,
  Maximize2,
  RefreshCw,
  Sparkles,
  StepForward,
  Trash2,
  User,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { shortModelName } from '@/lib/chutes-pricing'
import {
  useIsContentFailed,
  useIsStreaming,
  useMessage,
  useMessageGraphStore,
} from '@/lib/stores/messageGraphStore'
import { loadFullTree, loadVisibleNodeContent, retryFailedNodeContent } from '@/lib/stores/messageOperations'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { getActivePath } from '@/lib/utils/messageGraph'
import { extractThinkingContentCached } from '@/lib/utils/thinkingContent'
import { buildDisplayTree, layoutDisplayTree, type PositionedTreeNode, type TreeConnection } from '@/lib/utils/treeLayout'
import { hasMessageExtras } from '@/lib/message-payload'
import { MessageExtrasView } from './message-extras'
import { ChatMarkdown } from './markdown'
import { ThinkingPanel } from './thinking-panel'
import type { ConversationActions } from './types'
import { IconButton, SmallButton, Spinner, cn } from '../ui'

/**
 * Tree view: every message of the chat as a node, laid out by
 * lib/utils/treeLayout (iterative, so very long chats don't blow the
 * stack). The whole tree loads metadata-first (`loadFullTree`); content is
 * decrypted lazily for the active path and the node you select.
 */

const NODE_SIZE = 44
const H_GAP = 14
const V_SPACING = 64
const PADDING = 40
const MIN_ZOOM = 0.25
const MAX_ZOOM = 2

/** The active path's colour: the legend swatch and the edges share it. */
export const ACTIVE_PATH_STROKE = 'rgb(var(--rgb-copper))'
const ACTIVE_PATH_SWATCH = 'bg-copper'
const INACTIVE_STROKE = 'rgb(var(--rgb-border))'

type TreeViewProps = ConversationActions & { chatId: string }

function previewOf(content: string, max = 140): string {
  const flat = extractThinkingContentCached(content || '').cleanContent.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const TreeEdge = memo(function TreeEdge({ connection, streaming }: { connection: TreeConnection; streaming: boolean }) {
  const { fromX, fromY, toX, toY, isActive } = connection
  const midY = (fromY + toY) / 2
  const d = `M ${fromX} ${fromY} C ${fromX} ${midY}, ${toX} ${midY}, ${toX} ${toY}`
  return (
    <path
      d={d}
      fill="none"
      stroke={isActive ? ACTIVE_PATH_STROKE : INACTIVE_STROKE}
      strokeWidth={isActive ? 2 : 1}
      strokeLinecap="square"
      strokeDasharray={streaming ? '4 4' : undefined}
      data-active={isActive ? 'true' : 'false'}
    />
  )
})

const TreeNodeButton = memo(function TreeNodeButton({ position, selected, isLeaf, streaming, onSelect }: {
  position: PositionedTreeNode
  selected: boolean
  isLeaf: boolean
  streaming: boolean
  onSelect: (id: string) => void
}) {
  const { node, x, y } = position
  const isUser = node.sender === 'user'
  const label = isUser ? 'You' : shortModelName(node.model)
  const preview = node.contentLoaded === false ? '' : previewOf(node.content)
  return (
    <button
      type="button"
      data-testid="tree-node"
      data-message-id={node.id}
      data-active={node.is_on_active_path ? 'true' : 'false'}
      aria-pressed={selected}
      aria-label={`${label}${preview ? `: ${preview}` : ''}${node.is_on_active_path ? ' (active path)' : ''}`}
      title={preview ? `${label}: ${preview}` : label}
      onClick={() => onSelect(node.id)}
      style={{ left: x, top: y, width: NODE_SIZE, height: NODE_SIZE }}
      className={cn(
        'absolute flex items-center justify-center border transition-colors',
        isUser ? '' : 'rounded-full',
        node.is_on_active_path
          ? (isUser ? 'border-fg bg-elevated text-fg' : 'border-copper bg-elevated text-copper')
          : 'border-border bg-bg text-muted hover:border-boundary hover:text-fg',
        selected && 'ring-2 ring-focus ring-offset-2 ring-offset-bg',
        streaming && 'animate-pulse',
      )}
    >
      {isUser ? <User className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" /> : <Bot className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
      {isLeaf && node.is_on_active_path ? (
        <span aria-hidden="true" className={cn('absolute -right-1 -top-1 h-2 w-2', ACTIVE_PATH_SWATCH)} />
      ) : null}
    </button>
  )
})

function NodeDetail({ messageId, onClose, actions, busy, expandReasoning }: {
  messageId: string
  onClose: () => void
  actions: ConversationActions
  busy: boolean
  expandReasoning: boolean
}) {
  const message = useMessage(messageId)
  const contentLoaded = useMessageGraphStore((s) => s.nodes.get(messageId)?.contentLoaded)
  const hasChildren = useMessageGraphStore((s) => {
    const node = s.nodes.get(messageId)
    return !!node && (node.childIds.some((c) => s.nodes.has(c)) || Boolean(node.message.has_children))
  })
  // Keyed on shape + leaf, not every content write (streaming chunks).
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const activeLeafId = useMessageGraphStore((s) => s.activeLeafId)
  const onActivePath = useMemo(() => {
    void structuralVersion
    return getActivePath(useMessageGraphStore.getState().nodes, activeLeafId).includes(messageId)
  }, [structuralVersion, activeLeafId, messageId])
  const failed = useIsContentFailed(messageId)

  useEffect(() => {
    if (contentLoaded === false && !failed) {
      loadVisibleNodeContent([messageId]).catch((err) => console.warn('[tree-view] content load failed:', err))
    }
  }, [messageId, contentLoaded, failed])

  if (!message) return null
  const isAssistant = message.sender === 'assistant'
  const { thinkingContent, cleanContent } = extractThinkingContentCached(message.content || '')

  return (
    <aside
      aria-label="Selected message"
      data-testid="tree-node-detail"
      className="flex w-full flex-col border-t border-border bg-elevated md:w-96 md:border-l md:border-t-0"
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          <p className={cn('truncate font-mono text-[11px] font-medium uppercase tracking-[0.08em]', isAssistant ? 'text-copper' : 'text-muted')} title={message.model}>{isAssistant ? shortModelName(message.model) : 'You'}</p>
          <p className="mono-meta mt-0.5">
            {new Date(message.timestamp).toLocaleString()}
            {onActivePath ? ' · on the active path' : ''}
          </p>
        </div>
        <IconButton label="Close details" onClick={onClose}><X className="h-4 w-4" strokeWidth={1.75} /></IconButton>
      </header>
      <div className="max-h-[40vh] flex-1 overflow-y-auto px-3 py-2 md:max-h-none">
        {contentLoaded === false ? (
          failed ? (
            <div className="flex items-center gap-2 text-sm text-danger">
              Couldn’t load this message.
              <SmallButton className="px-2 py-0.5 text-xs" onClick={() => void retryFailedNodeContent([messageId])}>Retry</SmallButton>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-sm text-muted"><Spinner className="h-3 w-3" /> Decrypting…</div>
          )
        ) : (
          <>
            <MessageExtrasView extras={message} position="before" />
            {isAssistant && thinkingContent ? <ThinkingPanel thinking={thinkingContent} defaultOpen={expandReasoning} /> : null}
            {cleanContent
              ? (isAssistant ? <ChatMarkdown content={cleanContent} /> : <p className="chat-prose whitespace-pre-wrap">{cleanContent}</p>)
              : hasMessageExtras(message) ? null : <p className="text-sm italic text-muted">Empty message</p>}
            <MessageExtrasView extras={message} position="after" />
          </>
        )}
      </div>
      <footer className="flex flex-wrap gap-1.5 border-t border-border px-3 py-2">
        {!onActivePath ? (
          <SmallButton variant="primary" disabled={busy} onClick={() => void actions.onSwitchBranch(messageId)}>
            Switch to this branch
          </SmallButton>
        ) : null}
        {isAssistant ? (
          <SmallButton disabled={busy} onClick={() => void actions.onReroll(messageId)}>
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} /> Regenerate
          </SmallButton>
        ) : (
          <SmallButton disabled={busy} onClick={() => void actions.onReroll(messageId)}>
            <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} /> Generate response
          </SmallButton>
        )}
        {isAssistant && !hasChildren ? (
          <SmallButton disabled={busy} onClick={() => void actions.onContinue(messageId, 'api')}>
            <StepForward className="h-3.5 w-3.5" strokeWidth={1.75} /> Continue
          </SmallButton>
        ) : null}
        {actions.onFork ? (
          <SmallButton disabled={busy} onClick={() => void actions.onFork?.(messageId)}>
            <GitFork className="h-3.5 w-3.5" strokeWidth={1.75} /> Fork
          </SmallButton>
        ) : null}
        <SmallButton variant="ghost" disabled={busy} onClick={() => void actions.onDelete(messageId)}>
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} /> Delete
        </SmallButton>
      </footer>
    </aside>
  )
}

export function TreeView({ chatId, ...actionProps }: TreeViewProps) {
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const activeLeafId = useMessageGraphStore((s) => s.activeLeafId)
  const streamingIds = useMessageGraphStore((s) => s.streaming.nodeIds)
  const busy = useIsStreaming()
  const expandReasoning = usePreferencesStore((s) => s.chatUISettings.expand_reasoning)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [loading, setLoading] = useState(true)
  const [truncated, setTruncated] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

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
  }), [Boolean(actionProps.onFork)]) // eslint-disable-line react-hooks/exhaustive-deps

  // Metadata-first full tree load on open.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setTruncated(false)
    setLoadError(null)
    setSelectedId(null)
    loadFullTree()
      .then((complete) => {
        if (!cancelled) setTruncated(complete === false)
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Failed to load the message tree.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [chatId])

  const build = useMemo(() => {
    void structuralVersion
    return buildDisplayTree(useMessageGraphStore.getState().nodes, activeLeafId, { nodeSize: NODE_SIZE, hGap: H_GAP })
  }, [structuralVersion, activeLeafId])

  const layout = useMemo(
    () => layoutDisplayTree(build.tree, build.subtreeWidths, { nodeSize: NODE_SIZE, hGap: H_GAP, vSpacing: V_SPACING, padding: PADDING }),
    [build],
  )

  // Drop a selection whose node was deleted.
  useEffect(() => {
    if (selectedId && !build.treeNodeMap.has(selectedId)) setSelectedId(null)
  }, [build, selectedId])

  // Hydrate the active path's skeleton nodes (the selected node hydrates in its panel).
  useEffect(() => {
    const nodes = useMessageGraphStore.getState().nodes
    const unloaded = getActivePath(nodes, activeLeafId).filter((id) => nodes.get(id)?.contentLoaded === false)
    if (unloaded.length === 0) return
    loadVisibleNodeContent(unloaded).catch((err) => console.warn('[tree-view] content load failed:', err))
  }, [structuralVersion, activeLeafId])

  // Center the active leaf once per chat, after the first layout with nodes.
  const scrollRef = useRef<HTMLDivElement>(null)
  const centeredForRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (centeredForRef.current === chatId || layout.nodes.length === 0) return
    const el = scrollRef.current
    if (!el) return
    const target = layout.nodes.find((n) => n.node.id === activeLeafId) ?? layout.nodes[layout.nodes.length - 1]
    centeredForRef.current = chatId
    el.scrollLeft = Math.max(0, (target.x + NODE_SIZE / 2) * zoom - el.clientWidth / 2)
    el.scrollTop = Math.max(0, (target.y + NODE_SIZE / 2) * zoom - el.clientHeight / 2)
  }, [chatId, layout, activeLeafId, zoom])

  const leafIds = useMemo(() => {
    const leaves = new Set<string>()
    for (const [id, node] of build.treeNodeMap) if (node.children.length === 0) leaves.add(id)
    return leaves
  }, [build])

  const { width, height } = layout.dimensions
  const isEmpty = build.tree.length === 0

  return (
    <div className="flex h-full flex-col md:flex-row" data-testid="tree-view">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 font-mono text-[11px] text-muted">
          <div className="flex items-center gap-3" aria-label="Legend">
            <span className="flex items-center gap-1.5"><span className={cn('inline-block h-0.5 w-5', ACTIVE_PATH_SWATCH)} /><span>Active path</span></span>
            <span className="flex items-center gap-1.5"><span className="inline-block h-px w-5 bg-boundary" /><span>Other branches</span></span>
            <span className="flex items-center gap-1"><User className="h-3.5 w-3.5" strokeWidth={1.75} /> You</span>
            <span className="flex items-center gap-1"><Bot className="h-3.5 w-3.5" strokeWidth={1.75} /> Model</span>
          </div>
          <div className="flex items-center gap-1">
            {loading ? <Spinner className="mr-1 h-3 w-3" /> : null}
            <IconButton label="Zoom out" disabled={zoom <= MIN_ZOOM} onClick={() => setZoom((z) => Math.max(MIN_ZOOM, +(z - 0.25).toFixed(2)))}>
              <ZoomOut className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
            <span className="w-10 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
            <IconButton label="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={() => setZoom((z) => Math.min(MAX_ZOOM, +(z + 0.25).toFixed(2)))}>
              <ZoomIn className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
            <IconButton label="Reset zoom" onClick={() => setZoom(1)}>
              <Maximize2 className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
          </div>
        </div>
        {truncated ? (
          <p role="status" data-testid="tree-truncated" className="border-b border-border bg-warning-surface px-3 py-1.5 text-xs text-fg">
            This chat is too large to show every message here; the newest messages may be missing from the tree.
          </p>
        ) : null}
        {loadError ? (
          <p role="alert" className="border-b border-border px-3 py-1.5 text-xs text-danger">{loadError}</p>
        ) : null}
        <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto">
          {isEmpty ? (
            <p className="py-16 text-center text-sm text-muted">{loading ? 'Loading the message tree…' : 'No messages yet.'}</p>
          ) : (
            <div style={{ width: width * zoom, height: height * zoom }} className="relative">
              <div
                className="absolute left-0 top-0"
                style={{ width, height, transform: `scale(${zoom})`, transformOrigin: '0 0' }}
              >
                <svg width={width} height={height} className="pointer-events-none absolute inset-0" aria-hidden="true">
                  {layout.connections.map((connection) => (
                    <TreeEdge key={connection.toNodeId} connection={connection} streaming={streamingIds.has(connection.toNodeId)} />
                  ))}
                </svg>
                {layout.nodes.map((position) => (
                  <TreeNodeButton
                    key={position.node.id}
                    position={position}
                    selected={position.node.id === selectedId}
                    isLeaf={leafIds.has(position.node.id)}
                    streaming={streamingIds.has(position.node.id)}
                    onSelect={setSelectedId}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {selectedId ? (
        <NodeDetail
          messageId={selectedId}
          onClose={() => setSelectedId(null)}
          actions={actions}
          busy={busy}
          expandReasoning={expandReasoning}
        />
      ) : null}
    </div>
  )
}

export default TreeView
