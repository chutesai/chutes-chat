import React from 'react'
import { Check, Copy } from 'lucide-react'
import { createShareLink } from '@/lib/share-snapshot'
import type { ShareScope } from '@/lib/api'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { Modal, Select, SmallButton, Spinner, cn, fieldClass, radioClass } from '../ui'
import { SharedLinksList } from './shared-links-list'

const EXPIRY_OPTIONS: Array<{ value: string; label: string; days: number | null }> = [
  { value: 'never', label: 'Never', days: null },
  { value: '1', label: 'After 1 day', days: 1 },
  { value: '7', label: 'After 7 days', days: 7 },
  { value: '30', label: 'After 30 days', days: 30 },
]

/**
 * Share a chat as a private link: this branch up to a message (default: the
 * latest) or the whole tree, with an optional expiry. Everything is
 * encrypted here under a new key that only the link carries. Lists the
 * chat's live links below, with copy and revoke.
 */
export function ShareDialog({ open, onClose, chatId, messageId, creds }: {
  open: boolean
  onClose: () => void
  chatId: string
  /** "Share up to here": the last message of the shared branch. Null: the active branch's latest message. */
  messageId: string | null
  creds: EncryptionCredentials
}) {
  const [scope, setScope] = React.useState<ShareScope>('path')
  const [expiry, setExpiry] = React.useState('never')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [link, setLink] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)
  const [refreshKey, setRefreshKey] = React.useState(0)

  React.useEffect(() => {
    if (!open) return
    setScope('path')
    setExpiry('never')
    setError(null)
    setLink(null)
    setCopied(false)
  }, [open, chatId, messageId])

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const created = await createShareLink({
        chatId,
        scope,
        targetMessageId: scope === 'path' ? messageId : null,
        expiresInDays: EXPIRY_OPTIONS.find((o) => o.value === expiry)?.days ?? null,
        creds,
      })
      setLink(created.url)
      setRefreshKey((n) => n + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create the link.')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard unavailable: the field is selectable
    }
  }

  const scopes: Array<{ value: ShareScope; label: string; hint: string }> = [
    {
      value: 'path',
      label: messageId ? 'This branch, up to this message' : 'This branch',
      hint: 'The conversation from the start to here, as it reads now.',
    },
    { value: 'tree', label: 'Whole chat, every branch', hint: 'Every version and branch; viewers can switch between them.' },
  ]

  return (
    <Modal isOpen={open} onClose={onClose} title="Share chat" testId="share-dialog">
      <div className="space-y-4 px-5 py-4">
        <p className="text-sm leading-relaxed text-reading">
          Anyone with the link can read what you share, including its images and files. The link carries the key,
          so the server can’t read it. Your instructions, system prompt and summaries aren’t shared.
        </p>

        <fieldset disabled={busy || Boolean(link)} className="space-y-2">
          <legend className="eyebrow mb-2">What to share</legend>
          <div role="radiogroup" aria-label="What to share" className="space-y-2">
            {scopes.map((option) => (
              <label
                key={option.value}
                className={cn(
                  'flex cursor-pointer items-start gap-2.5 border px-3 py-2.5 text-sm transition-colors',
                  scope === option.value ? 'border-fg bg-surface' : 'border-border hover:border-boundary',
                )}
              >
                <input
                  type="radio"
                  name="share-scope"
                  value={option.value}
                  checked={scope === option.value}
                  onChange={() => setScope(option.value)}
                  aria-label={option.label}
                  aria-describedby={`share-scope-hint-${option.value}`}
                  className={radioClass}
                />
                <span>
                  <span className="block text-fg">{option.label}</span>
                  <span id={`share-scope-hint-${option.value}`} className="block text-xs text-muted">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <label className="flex items-center justify-between gap-3 pt-1 text-sm">
            <span className="text-fg">Link expires</span>
            <Select
              aria-label="Link expires"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
              className="h-8 pl-2 text-sm"
            >
              {EXPIRY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </label>
        </fieldset>

        {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}

        {link ? (
          <div className="space-y-2" data-testid="share-link-result">
            <label htmlFor="share-link" className="eyebrow block">Your link</label>
            <div className="flex gap-2">
              <input
                id="share-link"
                aria-label="Share link"
                readOnly
                value={link}
                onFocus={(e) => e.currentTarget.select()}
                className={cn('h-9 min-w-0 flex-1 px-2 font-mono text-xs', fieldClass)}
              />
              <SmallButton variant="primary" onClick={() => void copy()}>
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied ? 'Copied' : 'Copy link'}
              </SmallButton>
            </div>
            <p className="text-xs text-muted">Later edits aren’t included: share again to send a newer version.</p>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <SmallButton variant="ghost" onClick={onClose} disabled={busy}>Cancel</SmallButton>
            <SmallButton variant="primary" onClick={() => void create()} disabled={busy}>
              {busy ? <><Spinner className="h-3.5 w-3.5" /> Encrypting…</> : 'Create link'}
            </SmallButton>
          </div>
        )}

        <div className="border-t border-border pt-3">
          <h3 className="eyebrow mb-2">Links to this chat</h3>
          <SharedLinksList chatId={chatId} creds={creds} refreshKey={refreshKey} emptyText="No links to this chat yet." />
        </div>
      </div>
    </Modal>
  )
}
