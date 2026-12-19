import React from 'react'
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react'
import { downloadBlob } from '@/lib/file-decryption'
import { useDecryptedFileUrl } from '@/lib/hooks/useDecryptedFile'
import { IconButton, Modal, SmallButton, Spinner } from '../ui'

export interface LightboxItem {
  fileId: string
  name: string
  caption?: string
}

/** Full-size view of decrypted images, with download (of the decrypted file) and prev/next. */
export function Lightbox({ items, index, onClose, onIndexChange }: {
  items: LightboxItem[]
  index: number
  onClose: () => void
  onIndexChange?: (index: number) => void
}) {
  const item = items[index]
  const state = useDecryptedFileUrl(item?.fileId)
  const hasPrev = index > 0
  const hasNext = index < items.length - 1

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && hasPrev) onIndexChange?.(index - 1)
      if (e.key === 'ArrowRight' && hasNext) onIndexChange?.(index + 1)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [index, hasPrev, hasNext, onIndexChange])

  if (!item) return null
  const filename = state.metadata?.name || item.name
  return (
    <Modal isOpen onClose={onClose} labelledBy="lightbox-title" className="max-w-5xl" testId="image-lightbox">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <h2 id="lightbox-title" className="min-w-0 flex-1 truncate text-sm font-medium">{item.caption || filename}</h2>
        <SmallButton
          disabled={state.status !== 'ready' || !state.url}
          onClick={() => state.url && downloadBlob(state.url, filename, state.metadata?.mime, state.metadata?.kind ?? 'image')}
        >
          <Download className="h-4 w-4" /> Download
        </SmallButton>
        <IconButton label="Close image" onClick={onClose}>
          <X className="h-4 w-4" />
        </IconButton>
      </div>
      <div className="relative flex min-h-[40vh] items-center justify-center bg-bg p-3">
        {state.status === 'ready' && state.url ? (
          <img src={state.url} alt={item.caption || item.name} className="max-h-[75dvh] max-w-full object-contain" />
        ) : state.status === 'deleted' ? (
          <p className="text-sm text-muted">This file was deleted.</p>
        ) : state.status === 'error' ? (
          <div className="text-center text-sm text-muted">
            <p>Couldn&apos;t decrypt this image.</p>
            <SmallButton className="mt-2" onClick={state.retry}>Retry</SmallButton>
          </div>
        ) : (
          <Spinner />
        )}
        {hasPrev ? (
          <IconButton label="Previous image" className="absolute left-2 top-1/2 -translate-y-1/2 border border-border bg-elevated text-fg" onClick={() => onIndexChange?.(index - 1)}>
            <ChevronLeft className="h-5 w-5" />
          </IconButton>
        ) : null}
        {hasNext ? (
          <IconButton label="Next image" className="absolute right-2 top-1/2 -translate-y-1/2 border border-border bg-elevated text-fg" onClick={() => onIndexChange?.(index + 1)}>
            <ChevronRight className="h-5 w-5" />
          </IconButton>
        ) : null}
      </div>
    </Modal>
  )
}
