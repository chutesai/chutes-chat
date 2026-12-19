/** Client-box size of the chat scroll container at a ResizeObserver tick. */
export interface ContainerSize {
  width: number
  height: number
}

type ScrollBox = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight' | 'clientWidth'>

// Sub-pixel slack: on fractional device-pixel ratios the browser's max
// scrollTop can sit a fraction of a pixel short of scrollHeight - clientHeight.
const PINNED_TOLERANCE_PX = 2

export function isPinnedToBottom(box: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= PINNED_TOLERANCE_PX
}

/**
 * Should a resize of the chat scroll container snap the view back to the
 * bottom while auto-follow is armed?
 *
 * An armed follow doesn't mean the view is at the bottom. When the follow
 * itself put the view where it is (including a glide that stopped a few
 * pixels short), the resize keeps following, so the tail of the last
 * message stays visible as the composer grows. But the user can hold a
 * reading position with the follow still armed: it re-arms anywhere in the
 * 100px near-bottom zone, and a restored last-read position leaves it armed
 * too. A height-only resize there (the composer growing as they type, the
 * soft keyboard, a strip appearing above the input) doesn't move any
 * content, so snapping would only pull the view away from what they were
 * reading (on a phone, typing would jump the chat to the reroll controls).
 * It follows only if that view was at the bottom anyway.
 *
 * A width change reflows the content, so the pre-resize position can't be
 * recovered; it, and the observer's first tick, keep following.
 */
export function shouldFollowContainerResize(
  previous: ContainerSize | null,
  box: ScrollBox,
  holdingReadingPosition: boolean,
): boolean {
  if (!holdingReadingPosition) return true
  if (!previous || previous.width !== box.clientWidth) return true
  // Already at the bottom (including a grow that clamped scrollTop there):
  // following is a no-op, so it's always safe.
  if (isPinnedToBottom(box)) return true
  // A shrink leaves scrollTop where it was, so the distance from the bottom
  // measured against the old height is where the view was before it.
  return box.scrollHeight - box.scrollTop - previous.height <= PINNED_TOLERANCE_PX
}
