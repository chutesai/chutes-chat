import React from 'react'
import { Check, Copy, Link2, Trash2 } from 'lucide-react'
import * as api from '@/lib/api'
import { shareLinkFromItem } from '@/lib/share-snapshot'
import { Aad } from '@/lib/encryption'
import { decryptOptional, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { useDialogs } from '../dialogs'
import { SmallButton, Spinner } from '../ui'

function formatDate(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function expiryLabel(iso: string | null): string {
  if (!iso) return 'Never expires'
  return `Expires ${formatDate(iso)}`
}

interface Row {
  item: api.ShareItem
  chatTitle?: string | null
}

/**
 * The owner's live share links, of one chat or of every chat, with Copy
 * link (the key comes back from the owner's encrypted copy) and Revoke.
 */
export function SharedLinksList({ chatId, creds, showChatTitles = false, refreshKey = 0, emptyText }: {
  chatId?: string
  creds: EncryptionCredentials | null
  showChatTitles?: boolean
  /** Bump to reload (after creating a link). */
  refreshKey?: number
  emptyText?: string
}) {
  const dialogs = useDialogs()
  const [rows, setRows] = React.useState<Row[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    setError(null)
    api.listShares(chatId)
      .then(async (items) => {
        const withTitles = await Promise.all(items.map(async (item) => ({
          item,
          chatTitle: showChatTitles && creds
            ? await decryptOptional(item.chat_title_encrypted, item.chat_title_iv, item.chat_title_enc_version, creds, Aad.title(item.chat_id))
            : undefined,
        })))
        if (!cancelled) setRows(withTitles)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load your links.')
      })
    return () => {
      cancelled = true
    }
  }, [chatId, creds, showChatTitles, refreshKey])

  const copy = async (item: api.ShareItem) => {
    if (!creds) return
    setBusy(item.id)
    try {
      const url = await shareLinkFromItem(item, creds)
      if (!url) {
        dialogs.showAlert('This link’s key isn’t available any more. Revoke it and share again.', { type: 'warning' })
        return
      }
      await navigator.clipboard.writeText(url)
      setCopied(item.id)
      setTimeout(() => setCopied((id) => (id === item.id ? null : id)), 1500)
    } catch {
      dialogs.showAlert('Couldn’t copy the link.', { type: 'error' })
    } finally {
      setBusy(null)
    }
  }

  const revoke = async (item: api.ShareItem) => {
    const ok = await dialogs.showConfirm(
      'Anyone who has this link will no longer be able to open it. Copies people already made in their own accounts stay theirs.',
      { title: 'Revoke this link?', confirmText: 'Revoke', type: 'warning' },
    )
    if (!ok) return
    setBusy(item.id)
    try {
      await api.revokeShare(item.id)
      setRows((list) => list?.filter((row) => row.item.id !== item.id) ?? null)
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to revoke the link.', { type: 'error' })
    } finally {
      setBusy(null)
    }
  }

  if (error) return <p role="alert" className="text-sm text-danger">{error}</p>
  if (!rows) return <div className="flex items-center gap-2 text-sm text-muted"><Spinner /> Loading links…</div>
  if (rows.length === 0) return <p className="text-sm text-muted" data-testid="shared-links-empty">{emptyText ?? 'No shared links.'}</p>

  return (
    <ul className="divide-y divide-border border border-border bg-elevated" data-testid="shared-links">
      {rows.map(({ item, chatTitle }) => (
        <li key={item.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="shared-link" data-share-id={item.id}>
          <Link2 className="h-4 w-4 shrink-0 text-copper" strokeWidth={1.75} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            {showChatTitles ? <p className="truncate text-sm text-fg">{chatTitle || 'Untitled chat'}</p> : null}
            <p className="font-mono text-[11px] text-muted">
              {item.scope === 'tree' ? 'Whole chat' : 'One branch'} · shared {formatDate(item.created_at)} · {expiryLabel(item.expires_at)}
              {item.file_count ? ` · ${item.file_count} file${item.file_count === 1 ? '' : 's'}` : ''}
            </p>
          </div>
          <SmallButton onClick={() => void copy(item)} disabled={busy === item.id || !item.owner_key_encrypted} aria-label="Copy this link">
            {copied === item.id ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied === item.id ? 'Copied' : 'Copy'}
          </SmallButton>
          <SmallButton variant="ghost" className="text-danger" onClick={() => void revoke(item)} disabled={busy === item.id} aria-label="Revoke this link">
            <Trash2 className="h-4 w-4" /> Revoke
          </SmallButton>
        </li>
      ))}
    </ul>
  )
}
