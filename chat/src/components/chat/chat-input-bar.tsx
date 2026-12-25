import React from 'react'
import { AlertTriangle, ArrowUp, FileText, Paperclip, Square, X } from 'lucide-react'
import { ACCEPTED_FILE_TYPES, ACCEPTED_IMAGE_TYPES, formatBytes } from '@/lib/attachments'
import { useDraftState } from '@/lib/hooks/useDraftState'
import { INCOGNITO_DRAFT_KEY } from '@/lib/incognito'
import type { MessageAttachment } from '@/lib/message-payload'
import {
  addComposerFiles,
  releaseComposerAttachments,
  removeComposerAttachment,
  settleComposerAttachments,
  takeComposerAttachments,
  useComposerAttachments,
  type ComposerAttachment,
} from '@/lib/stores/composerAttachmentsStore'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { IconButton, Spinner, cn } from '../ui'

export interface ChatInputBarProps {
  /** Drafts are kept per chat ('new' for the new-chat screen; the incognito one is never written to storage). */
  draftKey: string
  /**
   * Resolves true once the message was accepted; on false the text and files
   * go back into the draft. `attachments` is passed only when files are attached.
   */
  onSend: (content: string, attachments?: MessageAttachment[]) => Promise<boolean>
  onStop: () => void
  isStreaming: boolean
  disabled?: boolean
  disabledReason?: string
  placeholder?: string
  /** Enter sends (Shift+Enter newline); otherwise Ctrl/Cmd+Enter sends. */
  enterToSend?: boolean
  /** Rendered above the input (billing notice). */
  notice?: React.ReactNode
  /** Attachments are offered when credentials are given (files are encrypted with them). */
  creds?: EncryptionCredentials | null
  /** `images`: image mode (attached images are edited); `none`: no attach button. */
  attachMode?: 'all' | 'images' | 'none'
  /** The attach button's name, when it isn't the mode's own. */
  attachLabel?: string
  /** Why the current draft can't be sent (shown above the box; Send is disabled). */
  sendBlockedReason?: string | null
  /** Controls next to the attach button (tool toggles, image-mode controls). */
  toolbar?: React.ReactNode
  /** A file was refused (type, size, count). */
  onAttachError?: (message: string) => void
  /** Require text even with files attached (image mode needs a prompt); otherwise files can be sent alone. */
  requireText?: boolean
  footerNote?: React.ReactNode
}

function AttachmentChip({ item, onRemove, kept }: { item: ComposerAttachment; onRemove: () => void; kept?: boolean }) {
  return (
    <li
      className={cn(
        'group/chip relative flex max-w-[14rem] items-center gap-2 border bg-elevated py-1 pl-1 pr-7 text-xs',
        item.status === 'error' ? 'border-danger' : 'border-border',
      )}
      data-testid="composer-attachment"
      data-status={item.status}
      title={item.error ?? item.name}
    >
      {item.previewUrl ? (
        <img src={item.previewUrl} alt="" className="h-9 w-9 shrink-0 object-cover" />
      ) : (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center bg-surface text-muted">
          {item.kind === 'pdf' ? <FileText className="h-4 w-4" strokeWidth={1.75} /> : <Paperclip className="h-4 w-4" strokeWidth={1.75} />}
        </span>
      )}
      <span className="min-w-0">
        <span className="block truncate text-fg">{item.name}</span>
        <span className={cn('flex items-center gap-1 font-mono text-[10px]', item.status === 'error' ? 'text-danger' : 'text-muted')}>
          {item.status === 'processing' ? <><Spinner className="h-2.5 w-2.5" /> {kept ? 'Reading…' : 'Encrypting…'}</>
            : item.status === 'error' ? (item.error ?? 'Failed')
              : formatBytes(item.size)}
        </span>
      </span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${item.name}`}
        className="absolute right-1 top-1 p-0.5 text-muted hover:bg-surface hover:text-fg"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </li>
  )
}

/**
 * The composer: an auto-growing textarea with a local-only draft (it holds
 * plaintext, so it never leaves this browser), attachments (picker and paste
 * here, drag-and-drop through the chat view; encrypted and uploaded as
 * they're added), Send, and Stop while a reply streams (Stop aborts the
 * upstream request).
 */
export function ChatInputBar({
  draftKey,
  onSend,
  onStop,
  isStreaming,
  disabled = false,
  disabledReason,
  placeholder = 'Message',
  enterToSend = true,
  notice,
  creds = null,
  attachMode = 'all',
  attachLabel,
  sendBlockedReason = null,
  toolbar,
  onAttachError,
  requireText = false,
  footerNote,
}: ChatInputBarProps) {
  const { value, setValue, clearDraft } = useDraftState({ key: `composer:${draftKey}`, initialValue: '', enabled: draftKey !== INCOGNITO_DRAFT_KEY })
  const attachments = useComposerAttachments(draftKey)
  const [sending, setSending] = React.useState(false)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const composing = React.useRef(false)
  const currentKeyRef = React.useRef(draftKey)
  React.useLayoutEffect(() => {
    currentKeyRef.current = draftKey
  }, [draftKey])

  // Grow with the content up to a cap.
  React.useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [value])

  React.useEffect(() => {
    textareaRef.current?.focus()
  }, [draftKey])

  const canAttach = Boolean(creds) && attachMode !== 'none'
  const failed = attachments.some((a) => a.status === 'error')
  const hasText = value.trim().length > 0
  const hasContent = requireText ? hasText : hasText || attachments.length > 0
  const blockedReason = sendBlockedReason ?? (failed ? 'Remove the files that failed to attach, then send.' : null)
  const canSend = !disabled && !sending && !isStreaming && hasContent && !blockedReason

  const addFiles = (files: File[]) => {
    if (!creds || files.length === 0) return
    const rejections = addComposerFiles(draftKey, files, creds, { imagesOnly: attachMode === 'images' })
    for (const message of rejections) onAttachError?.(message)
  }

  const submit = async () => {
    if (!canSend) return
    const sentFromKey = draftKey
    setSending(true)
    try {
      // Files still encrypting/uploading: wait for them (the chips spin).
      const settled = attachments.length > 0 ? await settleComposerAttachments(sentFromKey) : []
      if (settled.some((a) => a.status === 'error')) return
      const content = value
      // Clear right away so the box is ready for the next message; restore
      // the text (and files) if the send didn't go out. Not into another
      // chat's box: the user may have opened a different chat while it was
      // sending (the new-chat screen becoming the chat it created is the
      // same box).
      clearDraft()
      const taken = takeComposerAttachments(sentFromKey)
      const ready = taken.items.map((a) => a.ready?.attachment).filter((a): a is MessageAttachment => Boolean(a))
      const ok = ready.length > 0 ? await onSend(content, ready) : await onSend(content)
      if (!ok) {
        const sameBox = currentKeyRef.current === sentFromKey || sentFromKey === 'new'
        if (sameBox) {
          setValue(content)
          taken.restore(currentKeyRef.current)
        } else {
          // The send didn't go out and the user is elsewhere: keep the files with their draft.
          taken.restore(sentFromKey)
        }
      } else {
        releaseComposerAttachments(taken.items)
      }
    } finally {
      setSending(false)
      textareaRef.current?.focus()
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || composing.current || e.nativeEvent.isComposing) return
    const modifier = e.metaKey || e.ctrlKey
    if ((enterToSend && !e.shiftKey && !modifier) || (!enterToSend && modifier)) {
      e.preventDefault()
      void submit()
    }
  }

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return
    const files = Array.from(e.clipboardData?.files ?? [])
    if (files.length === 0) return
    // Pasted files attach; pasted text (if any) still goes into the box.
    if (!e.clipboardData.getData('text/plain')) e.preventDefault()
    addFiles(files)
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-4">
      {notice}
      {attachments.length > 0 ? (
        <ul className="mb-2 flex flex-wrap gap-2" aria-label="Attached files">
          {attachments.map((item) => (
            <AttachmentChip key={item.localId} item={item} kept={draftKey === INCOGNITO_DRAFT_KEY} onRemove={() => removeComposerAttachment(draftKey, item.localId)} />
          ))}
        </ul>
      ) : null}
      {sendBlockedReason ? (
        <p role="alert" className="mb-2 flex items-start gap-1.5 text-xs text-warning" data-testid="composer-blocked">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {sendBlockedReason}
        </p>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
        className="border border-boundary bg-elevated p-2 transition-colors focus-within:border-fg"
      >
        <div className="flex items-end gap-2">
          <textarea
            ref={textareaRef}
            aria-label="Message"
            rows={1}
            value={value}
            disabled={disabled}
            placeholder={disabled && disabledReason ? disabledReason : placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            className="max-h-80 min-h-[2.25rem] flex-1 resize-none bg-transparent px-2 py-1.5 text-[15px] leading-relaxed text-fg outline-hidden placeholder:text-muted focus-visible:outline-hidden disabled:opacity-60"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop generating"
              title="Stop generating"
              className="flex h-9 w-9 shrink-0 items-center justify-center bg-action text-action-fg hover:bg-action-hover"
            >
              <Square className="h-3.5 w-3.5" fill="currentColor" />
            </button>
          ) : (
            <button
              type="submit"
              aria-label="Send message"
              title={enterToSend ? 'Send (Enter)' : 'Send (Ctrl+Enter)'}
              disabled={!canSend}
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center transition-colors',
                canSend ? 'bg-action text-action-fg hover:bg-action-hover' : 'bg-surface text-muted',
              )}
            >
              {sending ? <Spinner className="h-4 w-4 border-action-fg/30 border-t-action-fg" /> : <ArrowUp className="h-4 w-4" />}
            </button>
          )}
        </div>
        {canAttach || toolbar ? (
          <div className="mt-1 flex flex-wrap items-center gap-1 border-t border-border pt-1.5">
            {canAttach ? (
              <>
                <IconButton
                  label={attachLabel ?? (attachMode === 'images' ? 'Attach images to edit' : 'Attach files')}
                  className="h-7 w-7"
                  disabled={disabled}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip className="h-4 w-4" strokeWidth={1.75} />
                </IconButton>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  data-testid="composer-file-input"
                  accept={attachMode === 'images' ? ACCEPTED_IMAGE_TYPES : ACCEPTED_FILE_TYPES}
                  onChange={(e) => {
                    addFiles(Array.from(e.target.files ?? []))
                    e.target.value = ''
                  }}
                />
              </>
            ) : null}
            {toolbar}
          </div>
        ) : null}
      </form>
      <p className="mono-meta mt-2 text-center text-[10.5px]">
        {footerNote ?? 'Chats are encrypted in this browser before they are stored. Replies are billed to your Chutes balance.'}
      </p>
    </div>
  )
}
