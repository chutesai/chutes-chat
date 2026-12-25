import React from 'react'
import { Link } from '@/lib/nav'
import { ArrowLeft, Download, FileText, Film, MessageSquare, Paperclip, Sparkles, Trash2 } from 'lucide-react'
import { Wordmark } from '../brand'
import { saveThemePreference } from '@/lib/stores/userSettingsStore'
import { ThemeToggle } from '../theme-toggle'
import * as api from '@/lib/api'
import { formatBytes } from '@/lib/attachments'
import { auth } from '@/lib/auth'
import type { FileMetadata } from '@/lib/file-crypto'
import { forgetFile, getFileMetadata, primeFileRecords } from '@/lib/file-decryption'
import { downloadDecryptedFile } from '@/lib/hooks/useDecryptedFile'
import { useDialogs } from '../dialogs'
import { EncryptedImage } from '../files/encrypted-image'
import { Lightbox } from '../files/lightbox'
import { IconButton, SmallButton, Spinner, cn } from '../ui'

export type LibraryFilter = 'all' | 'images' | 'generated' | 'documents'

export interface LibraryItem {
  record: api.FileRecord
  metadata?: FileMetadata
  metadataFailed?: boolean
}

const FILTERS: Array<{ value: LibraryFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'images', label: 'Images' },
  { value: 'generated', label: 'Generated' },
  { value: 'documents', label: 'Documents' },
]

const PAGE_SIZE = 40

export function matchesFilter(item: LibraryItem, filter: LibraryFilter): boolean {
  if (filter === 'all') return true
  const generated = item.record.purpose === 'generated'
  if (filter === 'generated') return generated
  const kind = item.metadata?.kind
  if (filter === 'images') return !generated && kind === 'image'
  return kind === 'text' || kind === 'pdf'
}

function chatHref(record: api.FileRecord): string | null {
  if (!record.chat_id) return null
  const params = new URLSearchParams({ c: record.chat_id })
  if (record.message_id) params.set('m', record.message_id)
  return `/?${params}`
}

function formatDate(value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function LibraryCard({ item, onOpenImage, onDelete }: {
  item: LibraryItem
  onOpenImage: () => void
  onDelete: () => void
}) {
  const dialogs = useDialogs()
  const { record, metadata } = item
  const [downloading, setDownloading] = React.useState(false)
  const isImage = metadata?.kind === 'image'
  const thumbId = metadata?.thumbnail_id ?? record.thumbnail_id ?? undefined
  const name = metadata?.name ?? (item.metadataFailed ? 'Unreadable file' : 'Decrypting…')
  const href = chatHref(record)
  const download = async () => {
    setDownloading(true)
    try {
      await downloadDecryptedFile(record.file_id, metadata?.name ?? 'file')
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Download failed.', { type: 'error' })
    } finally {
      setDownloading(false)
    }
  }

  return (
    <li className="flex flex-col overflow-hidden border border-border bg-elevated transition-colors hover:border-boundary" data-testid="library-item" data-file-id={record.file_id}>
      <div className="aspect-square w-full border-b border-border bg-surface">
        {isImage || thumbId ? (
          <EncryptedImage
            fileId={thumbId ?? record.file_id}
            fallbackFileId={isImage ? record.file_id : undefined}
            alt={metadata?.prompt || name}
            className="h-full w-full"
            onClick={isImage ? onOpenImage : undefined}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted">
            {metadata?.kind === 'pdf' ? <FileText className="h-10 w-10" strokeWidth={1.25} /> : metadata?.kind === 'video' ? <Film className="h-10 w-10" strokeWidth={1.25} /> : <Paperclip className="h-10 w-10" strokeWidth={1.25} />}
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-1 p-2.5">
        <p className="truncate text-sm text-fg" title={metadata?.prompt || name}>{name}</p>
        <p className="flex min-w-0 items-center gap-1 font-mono text-[10.5px] text-muted">
          {record.purpose === 'generated' ? <Sparkles className="h-3 w-3 shrink-0 text-copper" strokeWidth={1.75} aria-hidden="true" /> : null}
          <span className="truncate">
            {record.purpose === 'generated' ? 'Generated' : metadata?.kind === 'pdf' ? 'PDF' : metadata?.kind === 'image' ? 'Image' : 'File'}
            {metadata ? ` · ${formatBytes(metadata.size)}` : ''}
            {record.created_at ? ` · ${formatDate(record.created_at)}` : ''}
          </span>
        </p>
        <div className="mt-auto flex items-center gap-0.5 pt-1">
          {href ? (
            <Link href={href} className="inline-flex h-8 items-center gap-1 px-2 text-xs text-reading hover:bg-surface hover:text-fg" title="Open the chat message">
              <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.75} /> Open chat
            </Link>
          ) : (
            <span className="px-2 font-mono text-[10.5px] text-muted" title="Not attached to a message yet">Not in a chat</span>
          )}
          <span className="flex-1" />
          <IconButton label={`Download ${name}`} disabled={downloading || !metadata} onClick={() => void download()}>
            {downloading ? <Spinner className="h-3.5 w-3.5" /> : <Download className="h-4 w-4" />}
          </IconButton>
          <IconButton label={`Delete ${name}`} onClick={onDelete}>
            <Trash2 className="h-4 w-4" />
          </IconButton>
        </div>
      </div>
    </li>
  )
}

/**
 * /library: every file (attachments and generated images), newest first,
 * with thumbnails and names decrypted in the browser. Filter by kind, open
 * the source message, download the decrypted file, or delete it.
 */
export function LibraryPage() {
  const dialogs = useDialogs()
  const [items, setItems] = React.useState<LibraryItem[]>([])
  const [cursor, setCursor] = React.useState<string | null>(null)
  const [hasMore, setHasMore] = React.useState(true)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [filter, setFilter] = React.useState<LibraryFilter>('all')
  const [lightboxIndex, setLightboxIndex] = React.useState<number | null>(null)
  const loadSeq = React.useRef(0)

  const creds = React.useMemo(() => {
    const user = auth.getUser()
    return user ? { userId: user.id } : null
  }, [])

  const loadPage = React.useCallback(async (from: string | null) => {
    if (!creds) return
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    try {
      const page = await api.listFiles({ cursor: from, limit: PAGE_SIZE })
      if (seq !== loadSeq.current) return
      primeFileRecords(page.files)
      const fresh = page.files
        .filter((f) => f.purpose !== 'thumbnail' && !f.thumbnail_of)
        .map((record) => ({ record }))
      setItems((prev) => {
        const known = new Set(prev.map((i) => i.record.file_id))
        return [...prev, ...fresh.filter((i) => !known.has(i.record.file_id))]
      })
      setCursor(page.next_cursor)
      setHasMore(Boolean(page.next_cursor))
      // Names and kinds are encrypted: decrypt each card's metadata.
      await Promise.all(fresh.map(async ({ record }) => {
        let metadata: FileMetadata | undefined
        let failed = false
        try {
          metadata = await getFileMetadata(record.file_id, creds, record)
        } catch (err) {
          console.warn('Library: metadata decrypt failed', record.file_id, err)
          failed = true
        }
        setItems((prev) => prev.map((i) => (i.record.file_id === record.file_id ? { ...i, metadata, metadataFailed: failed } : i)))
      }))
    } catch (err) {
      if (seq === loadSeq.current) setError(err instanceof Error ? err.message : 'Failed to load your files.')
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [creds])

  React.useEffect(() => {
    void loadPage(null)
  }, [loadPage])

  const visible = items.filter((item) => matchesFilter(item, filter))
  const images = visible.filter((item) => item.metadata?.kind === 'image')

  const remove = async (item: LibraryItem) => {
    const name = item.metadata?.name ?? 'this file'
    const ok = await dialogs.showConfirm(
      `Delete ${name}? Messages that show it will say "file deleted". This cannot be undone.`,
      { title: 'Delete file', confirmText: 'Delete', type: 'warning' },
    )
    if (!ok) return
    try {
      await api.deleteFile(item.record.file_id)
      forgetFile(item.record.file_id)
      setItems((prev) => prev.filter((i) => i.record.file_id !== item.record.file_id))
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to delete the file.', { type: 'error' })
    }
  }

  return (
    <main className="flex min-h-[100dvh] w-full flex-col" data-testid="library-page">
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 sm:px-6">
        <Link href="/" aria-label="Chutes Chat" className="shrink-0"><Wordmark className="text-[19px]" /></Link>
        <span className="flex-1" />
        <ThemeToggle onChange={(theme) => void saveThemePreference(theme).catch(() => undefined)} />
      </div>
      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 sm:px-6">
      <header className="flex flex-wrap items-end gap-x-6 gap-y-3 pb-4 pt-8">
        <div>
          <Link href="/" className="inline-flex items-center gap-1 font-mono text-[11px] uppercase tracking-[0.08em] text-muted hover:text-fg">
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} /> Chats
          </Link>
          <h1 className="mt-2 text-[34px] font-medium leading-none tracking-[-0.03em]">Library</h1>
        </div>
        <div role="tablist" aria-label="Filter files" className="ml-auto flex items-center gap-5 self-end">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              role="tab"
              aria-selected={filter === f.value}
              onClick={() => setFilter(f.value)}
              className={cn('-mb-px border-b-2 pb-1.5 text-sm transition-colors', filter === f.value ? 'border-fg font-medium text-fg' : 'border-transparent text-muted hover:text-fg')}
            >
              {f.label}
            </button>
          ))}
        </div>
      </header>
      <p className="mb-5 border-t border-border pt-3 text-xs text-muted">
        Files are encrypted in your browser before upload; names and previews are decrypted here and never seen by the server.
      </p>
      {error ? (
        <div role="alert" className="mb-4 flex items-center gap-2 text-sm text-danger">
          {error}
          <SmallButton onClick={() => void loadPage(cursor)}>Retry</SmallButton>
        </div>
      ) : null}
      {visible.length > 0 ? (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {visible.map((item) => (
            <LibraryCard
              key={item.record.file_id}
              item={item}
              onOpenImage={() => setLightboxIndex(images.indexOf(item))}
              onDelete={() => void remove(item)}
            />
          ))}
        </ul>
      ) : !loading && !error ? (
        <p className="py-16 text-center text-sm text-muted">
          {items.length === 0
            ? 'No files yet. Attach files in a chat, or create images in Image mode.'
            : 'Nothing here for this filter yet.'}
        </p>
      ) : null}
      <div className="flex justify-center py-6">
        {loading ? <Spinner /> : hasMore && items.length > 0 ? (
          <SmallButton onClick={() => void loadPage(cursor)}>Load more</SmallButton>
        ) : null}
      </div>
      {lightboxIndex !== null && images[lightboxIndex] ? (
        <Lightbox
          items={images.map((item) => ({ fileId: item.record.file_id, name: item.metadata?.name ?? 'image', caption: item.metadata?.prompt }))}
          index={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onIndexChange={setLightboxIndex}
        />
      ) : null}
      </div>
    </main>
  )
}
