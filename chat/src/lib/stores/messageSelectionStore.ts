import { create } from 'zustand'

/**
 * Multi-select ("select messages to delete") state for the conversation
 * view. A store rather than ChatInterface state so each message row
 * subscribes to its own `selected` boolean: toggling one row re-renders that
 * row, not the virtualized list.
 *
 * Selection mode belongs to one chat (`chatId`); opening another chat turns
 * it off without anyone having to reset it.
 */
interface MessageSelectionState {
  /** The chat selection mode is on for, or null when it's off. */
  chatId: string | null
  selectedIds: ReadonlySet<string>
  /** Last row toggled by hand; the other end of a shift-click range. */
  anchorId: string | null
  start: (chatId: string, firstId?: string) => void
  toggle: (id: string) => void
  /**
   * Select every id between the anchor and `toId` in `orderedIds` (the rows
   * as shown). Without an anchor on screen it's a plain toggle.
   */
  selectRange: (orderedIds: readonly string[], toId: string) => void
  setSelected: (ids: Iterable<string>) => void
  exit: () => void
}

const EMPTY: ReadonlySet<string> = new Set()

export const useMessageSelectionStore = create<MessageSelectionState>((set, get) => ({
  chatId: null,
  selectedIds: EMPTY,
  anchorId: null,
  start: (chatId, firstId) => set({
    chatId,
    selectedIds: firstId ? new Set([firstId]) : EMPTY,
    anchorId: firstId ?? null,
  }),
  toggle: (id) => set((state) => {
    const next = new Set(state.selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return { selectedIds: next, anchorId: id }
  }),
  selectRange: (orderedIds, toId) => {
    const { anchorId } = get()
    const from = anchorId ? orderedIds.indexOf(anchorId) : -1
    const to = orderedIds.indexOf(toId)
    if (from === -1 || to === -1) {
      get().toggle(toId)
      return
    }
    const [lo, hi] = from < to ? [from, to] : [to, from]
    set((state) => {
      const next = new Set(state.selectedIds)
      for (const id of orderedIds.slice(lo, hi + 1)) next.add(id)
      return { selectedIds: next, anchorId: toId }
    })
  },
  setSelected: (ids) => set({ selectedIds: new Set(ids) }),
  exit: () => set({ chatId: null, selectedIds: EMPTY, anchorId: null }),
}))

/** Whether selection mode is on for `chatId`. */
export function useSelectionModeFor(chatId: string | null | undefined): boolean {
  return useMessageSelectionStore((s) => !!chatId && s.chatId === chatId)
}

export function useIsMessageSelected(messageId: string): boolean {
  return useMessageSelectionStore((s) => s.selectedIds.has(messageId))
}
