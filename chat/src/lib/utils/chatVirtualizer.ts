/**
 * Minimal surface needed to settle a dynamic virtual row without routing the
 * measurement back through TanStack's scroll-time suppression.
 */
export interface VirtualRowSizeWriter {
  resizeItem: (index: number, size: number) => void
}

/**
 * Commit the mounted row's real height directly to the virtualizer.
 *
 * `Virtualizer.measureElement()` skips its synchronous read while
 * scrolling, so a final streaming row can keep an obsolete height and leave
 * blank spacer pixels below it.
 */
export function settleVirtualRowSize(
  virtualizer: VirtualRowSizeWriter | null | undefined,
  row: Pick<HTMLElement, 'offsetHeight'> | null | undefined,
  index: number,
): boolean {
  if (!virtualizer || !row || index < 0) return false
  virtualizer.resizeItem(index, row.offsetHeight)
  return true
}
