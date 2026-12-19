import { memo, useMemo, useState } from 'react'
import { Trash2, X } from 'lucide-react'

import { useActiveBranchMessageIds, useIsStreaming } from '@/lib/stores/messageGraphStore'
import { useMessageSelectionStore } from '@/lib/stores/messageSelectionStore'

/** The rows selection mode offers: the messages shown in the conversation, in display order. */
export function useSelectableMessageIds(): string[] {
  return useActiveBranchMessageIds()
}

interface MessageSelectionBarProps {
  /** Deletes the given ids (display order); resolves true when it did. */
  onDelete: (messageIds: string[]) => Promise<boolean>
}

/**
 * Stands in for the composer while selection mode is on:
 * "N selected · Select all · Cancel · Delete".
 */
export const MessageSelectionBar = memo(function MessageSelectionBar({ onDelete }: MessageSelectionBarProps) {
  const selectableIds = useSelectableMessageIds()
  const selectedIds = useMessageSelectionStore((s) => s.selectedIds)
  const isTyping = useIsStreaming()
  const [deleting, setDeleting] = useState(false)

  // Only what is on screen counts: a branch switch (or a refresh) can take
  // selected rows out of view, and they must not be deleted unseen.
  const selectedVisible = useMemo(
    () => selectableIds.filter((id) => selectedIds.has(id)),
    [selectableIds, selectedIds],
  )
  const count = selectedVisible.length
  const allSelected = selectableIds.length > 0 && count === selectableIds.length

  const handleDelete = async () => {
    if (count === 0 || deleting) return
    setDeleting(true)
    try {
      const deleted = await onDelete(selectedVisible)
      if (deleted) useMessageSelectionStore.getState().exit()
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div
      role="toolbar"
      aria-label="Message selection"
      data-testid="message-selection-bar"
      className="flex flex-wrap items-center gap-1 border border-fg bg-elevated p-1.5 sm:gap-2 sm:p-2"
    >
      <span className="whitespace-nowrap px-1.5 font-mono text-[12px] tabular-nums text-fg sm:px-2" aria-live="polite">
        {count} selected
      </span>
      <button
        type="button"
        onClick={() => useMessageSelectionStore.getState().setSelected(allSelected ? [] : selectableIds)}
        disabled={selectableIds.length === 0 || deleting}
        className="min-h-9 px-2 text-sm text-muted hover:bg-surface hover:text-fg disabled:opacity-40 sm:px-3"
      >
        {allSelected ? 'Clear' : 'Select all'}
      </button>
      <div className="ml-auto flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          onClick={() => useMessageSelectionStore.getState().exit()}
          disabled={deleting}
          className="flex min-h-9 items-center gap-1.5 px-2.5 text-sm text-muted hover:bg-surface hover:text-fg disabled:opacity-40 sm:px-3"
        >
          <X className="hidden h-4 w-4 sm:block" aria-hidden="true" />
          Cancel
        </button>
        <button
          type="button"
          onClick={handleDelete}
          disabled={count === 0 || deleting || isTyping}
          title={isTyping ? 'Please wait for the current response' : undefined}
          className="flex min-h-9 items-center gap-1.5 bg-danger px-3 text-sm font-medium text-bg hover:opacity-90 disabled:opacity-40 sm:px-4"
        >
          <Trash2 className="hidden h-4 w-4 sm:block" aria-hidden="true" />
          {deleting ? 'Deleting…' : 'Delete'}
        </button>
      </div>
    </div>
  )
})
