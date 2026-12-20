import React from 'react'
import {
  Check,
  Copy,
  GitBranch,
  GitFork,
  ListChecks,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Share2,
  StepForward,
  Trash2,
} from 'lucide-react'
import { formatContextEventText, isTrimOnlyContextEvent } from '@/lib/context-events'
import { shortModelName } from '@/lib/chutes-pricing'
import { E2EMessageBadge } from './e2e-status'
import { useDraftState } from '@/lib/hooks/useDraftState'
import {
  useIsContentFailed,
  useIsStreamingNode,
  useMessage,
  useMessageGraphStore,
} from '@/lib/stores/messageGraphStore'
import { useIsMessageSelected, useMessageSelectionStore } from '@/lib/stores/messageSelectionStore'
import { extractThinkingContentCached } from '@/lib/utils/thinkingContent'
import { BranchNavigator, useBranchNavigation, useSwipeHandlers } from './branch-navigator'
import { ChatMarkdown } from './markdown'
import { MessageExtrasView } from './message-extras'
import { isImageReply } from '@/lib/message-payload'
import { isIncognitoChatId } from '@/lib/incognito'
import { ThinkingPanel } from './thinking-panel'
import type { ConversationActions } from './types'
import { IconButton, SmallButton, Spinner, cn, fieldClass, menuItemClass, menuPanelClass } from '../ui'

export interface ChatMessageProps {
  messageId: string
  actions: ConversationActions
  /** Ids shown in the list, in order (shift-click range selection). */
  orderedIds: readonly string[]
  isEditing: boolean
  onStartEdit: (messageId: string) => void
  onCancelEdit: () => void
  /** `mode`: in place, as a new branch, or as a new branch and regenerate the reply. */
  onSaveEdit: (messageId: string, content: string, mode: 'inplace' | 'branch' | 'branch-regenerate') => Promise<boolean>
  selectionMode: boolean
  onStartSelection?: (messageId: string) => void
  onRetryContent?: (messageId: string) => void
  onContextEventClick?: () => void
  /** Render this reply's context notice (the list shows only the newest one). */
  showContextNotice?: boolean
  hideTrimNotices?: boolean
  expandReasoning?: boolean
  actionsSide?: 'left' | 'right'
}

/** The per-message context notice ("Messages trimmed (…)", "summarized", "failed"). */
function ContextNotice({ messageId, hideTrimNotices, onClick }: { messageId: string; hideTrimNotices?: boolean; onClick?: () => void }) {
  const event = useMessage(messageId)?.context_event
  if (!event) return null
  if (hideTrimNotices && isTrimOnlyContextEvent(event)) return null
  const text = formatContextEventText(event)
  return (
    <div className="mb-2 flex justify-center">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'border px-3 py-0.5 font-mono text-[11px]',
          event.summary_failed ? 'border-warning/60 bg-warning-surface text-warning' : 'border-border text-muted hover:border-boundary hover:text-fg',
        )}
        data-testid="context-notice"
      >
        {text}
      </button>
    </div>
  )
}

function EditBox({ messageId, chatId, initial, sender, onCancel, onSave }: {
  messageId: string
  chatId: string
  initial: string
  sender: 'user' | 'assistant'
  onCancel: () => void
  onSave: (content: string, mode: 'inplace' | 'branch' | 'branch-regenerate') => Promise<boolean>
}) {
  // An incognito chat's edit is never kept as a draft in this browser's storage.
  const { value, setValue, clearDraft } = useDraftState({ key: `edit:${chatId}:${messageId}`, initialValue: initial, enabled: !isIncognitoChatId(chatId) })
  const [saving, setSaving] = React.useState(false)
  const save = async (mode: 'inplace' | 'branch' | 'branch-regenerate') => {
    if (!value.trim() || saving) return
    setSaving(true)
    try {
      if (await onSave(value, mode)) clearDraft()
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="space-y-2" data-testid="message-editor">
      <textarea
        aria-label="Edit message"
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        rows={Math.min(16, Math.max(3, value.split('\n').length + 1))}
        className={cn('w-full resize-y px-3 py-2 text-sm leading-relaxed', fieldClass)}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <SmallButton variant="ghost" onClick={() => { clearDraft(); onCancel() }} disabled={saving}>Cancel</SmallButton>
        <SmallButton onClick={() => void save('inplace')} disabled={saving || !value.trim()}>Save</SmallButton>
        <SmallButton onClick={() => void save('branch')} disabled={saving || !value.trim()} title="Keep the original as another version">
          Save as new branch
        </SmallButton>
        {sender === 'user' ? (
          <SmallButton variant="primary" onClick={() => void save('branch-regenerate')} disabled={saving || !value.trim()}>
            Save and regenerate
          </SmallButton>
        ) : null}
      </div>
    </div>
  )
}

/**
 * One conversation row: the sender label (the model's name for replies),
 * markdown content with a collapsible reasoning panel, the version
 * navigator, and the message actions.
 */
export const ChatMessage = React.memo(function ChatMessage({
  messageId,
  actions,
  orderedIds,
  isEditing,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  selectionMode,
  onStartSelection,
  onRetryContent,
  onContextEventClick,
  showContextNotice = true,
  hideTrimNotices,
  expandReasoning,
  actionsSide = 'right',
}: ChatMessageProps) {
  const message = useMessage(messageId)
  const isStreaming = useIsStreamingNode(messageId)
  const contentFailed = useIsContentFailed(messageId)
  const node = useMessageGraphStore((s) => s.nodes.get(messageId))
  const anyStreaming = useMessageGraphStore((s) => s.streaming.active || s.multiModel.active)
  const hasReplies = useMessageGraphStore((s) => {
    const n = s.nodes.get(messageId)
    return Boolean(n && (n.childIds.some((id) => s.nodes.has(id)) || n.message.has_children))
  })
  const selected = useIsMessageSelected(messageId)
  const nav = useBranchNavigation(messageId, actions.onSwitchBranch)
  const swipe = useSwipeHandlers(nav)
  const [copied, setCopied] = React.useState(false)
  const [menuOpen, setMenuOpen] = React.useState(false)

  if (!message) return null
  const isUser = message.sender === 'user'
  const { thinkingContent, cleanContent, hasOpenThink } = extractThinkingContentCached(message.content || '')
  const notLoaded = node?.contentLoaded === false
  const stored = node?.status === 'stored'
  const label = isUser ? 'You' : shortModelName(message.model)
  const imageReply = isImageReply(message)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cleanContent || message.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard unavailable
    }
  }

  const toggleSelected = (e: React.MouseEvent) => {
    const store = useMessageSelectionStore.getState()
    if (e.shiftKey) store.selectRange(orderedIds, messageId)
    else store.toggle(messageId)
  }

  const actionButtons = !selectionMode && !isEditing && stored && !isStreaming ? (
    <div
      className={cn(
        'flex items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover/msg:opacity-100 sm:focus-within:opacity-100',
        actionsSide === 'left' && 'flex-row-reverse',
      )}
      data-testid="message-actions"
    >
      <IconButton label="Copy message" onClick={() => void copy()}>
        {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
      </IconButton>
      <IconButton label="Edit message" disabled={anyStreaming} onClick={() => onStartEdit(messageId)}>
        <Pencil className="h-4 w-4" strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={isUser ? 'Generate response' : imageReply ? 'Regenerate image' : 'Regenerate response'}
        disabled={anyStreaming}
        onClick={() => void actions.onReroll(messageId)}
      >
        <RefreshCw className="h-4 w-4" strokeWidth={1.75} />
      </IconButton>
      {!isUser && !hasReplies && !imageReply ? (
        <IconButton label="Continue response" disabled={anyStreaming} onClick={() => void actions.onContinue(messageId, 'api')}>
          <StepForward className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
      ) : null}
      <div className="relative">
        <IconButton label="More actions" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
          <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
        {menuOpen ? (
          <div
            role="menu"
            className={cn('absolute z-20 mt-1 w-52', menuPanelClass, actionsSide === 'left' ? 'left-0' : 'right-0')}
            onMouseLeave={() => setMenuOpen(false)}
          >
            {[
              ...(actions.onFork ? [{ label: 'Fork from here', icon: GitFork, run: () => actions.onFork?.(messageId) }] : []),
              ...(actions.onShare ? [{ label: 'Share up to here', icon: Share2, run: () => actions.onShare?.(messageId) }] : []),
              ...(nav.total > 1 ? [{ label: 'View all versions', icon: GitBranch, run: () => actions.onViewHistory(messageId) }] : []),
              ...(!isUser && !hasReplies && !imageReply ? [{ label: 'Continue (as a new turn)', icon: StepForward, run: () => actions.onContinue(messageId, 'prompt'), disabled: anyStreaming }] : []),
              ...(onStartSelection ? [{ label: 'Select messages', icon: ListChecks, run: () => onStartSelection(messageId) }] : []),
              { label: 'Delete message', icon: Trash2, run: () => actions.onDelete(messageId), danger: true, disabled: anyStreaming },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={'disabled' in item ? item.disabled : false}
                onClick={() => {
                  setMenuOpen(false)
                  void item.run()
                }}
                className={cn(menuItemClass, 'danger' in item && item.danger ? 'text-danger' : 'text-fg')}
              >
                <item.icon className="h-4 w-4" strokeWidth={1.75} />
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  ) : null

  return (
    <div
      className="group/msg relative px-4 py-3"
      data-message-id={messageId}
      data-sender={message.sender}
      {...swipe}
    >
      {!isUser && showContextNotice ? <ContextNotice messageId={messageId} hideTrimNotices={hideTrimNotices} onClick={onContextEventClick} /> : null}
      <div className="flex gap-3">
        {selectionMode ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={selected}
            aria-label={`Select message from ${label}`}
            onClick={toggleSelected}
            className={cn(
              'mt-1 flex h-5 w-5 shrink-0 items-center justify-center border',
              selected ? 'border-action bg-action text-action-fg' : 'border-boundary',
            )}
          >
            {selected ? <Check className="h-3.5 w-3.5" /> : null}
          </button>
        ) : null}
        <div className="group/msgbubble min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-8 items-center gap-2">
            <span
              className={cn('font-mono text-[11px] font-medium uppercase tracking-[0.08em]', isUser ? 'text-muted' : 'text-copper')}
              title={isUser ? undefined : message.model}
            >
              {label}
            </span>
            {message.isEdited ? <span className="mono-meta">edited</span> : null}
            <E2EMessageBadge message={message} />
            {node?.status === 'pending' && !isStreaming && !isIncognitoChatId(message.chatId) ? <span className="mono-meta">Saving…</span> : null}
            <BranchNavigator nav={nav} />
            <div className={cn('flex-1', actionsSide === 'left' && 'order-first flex-none')} />
            {actionButtons}
          </div>
          <div className={cn(isUser ? 'border-l-2 border-border bg-surface px-4 py-3 text-fg' : 'text-reading')}>
            {isEditing ? (
              <EditBox
                messageId={messageId}
                chatId={message.chatId}
                initial={message.content}
                sender={message.sender}
                onCancel={onCancelEdit}
                onSave={(content, mode) => onSaveEdit(messageId, content, mode)}
              />
            ) : notLoaded ? (
              contentFailed ? (
                <div className="flex items-center gap-2 text-sm text-danger">
                  <span>This message couldn&apos;t be loaded.</span>
                  <SmallButton onClick={() => onRetryContent?.(messageId)}>Retry</SmallButton>
                </div>
              ) : (
                <div
                  aria-label="Loading message"
                  className="animate-pulse bg-surface"
                  style={{ height: Math.min(240, Math.max(24, Math.round((message.content_length ?? 120) / 6))) }}
                />
              )
            ) : (
              <>
                <MessageExtrasView extras={message} position="before" />
                {thinkingContent || (isStreaming && hasOpenThink) ? (
                  <ThinkingPanel thinking={thinkingContent} live={isStreaming && hasOpenThink} defaultOpen={expandReasoning} />
                ) : null}
                {cleanContent ? (
                  <ChatMarkdown content={cleanContent} streaming={isStreaming} />
                ) : isStreaming && !message.tools?.some((t) => t.status === 'running') ? (
                  <div className="flex items-center gap-2 py-1 text-sm text-muted" data-testid="typing-indicator">
                    <Spinner className="h-3.5 w-3.5" /> {hasOpenThink ? 'Thinking…' : 'Writing…'}
                  </div>
                ) : null}
                <MessageExtrasView extras={message} position="after" />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})
