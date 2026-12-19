/**
 * How many full-size images may replace their thumbnails at once
 * (components/files/encrypted-image.tsx). A decoded photo takes tens of MB
 * (12 MP: about 48 MB), and a phone browser reloads a tab that holds too
 * many. A new full image takes the slot of the one that has been off screen
 * longest, which goes back to its thumbnail; while every slot's image is on
 * screen, it waits for one to leave or go away.
 */
export const MAX_FULL_IMAGES = 4

export interface FullImageSlot {
  /** Whether the image is on screen; only an off-screen image gives its slot up. */
  setVisible(visible: boolean): void
  /** Give the slot back (the image unmounted or went back to its thumbnail). */
  release(): void
}

interface Holder {
  visible: boolean
  /** When it went off screen (a counter; the smallest is the longest off screen). */
  hiddenAt: number
  giveUp: () => void
}

const holders = new Set<Holder>()
const waiters = new Set<() => void>()
let clock = 0

function notify() {
  for (const waiter of [...waiters]) waiter()
}

/**
 * A slot for one full image, or null when every slot's image is on screen.
 * `giveUp` runs when another image takes the slot: the holder goes back to
 * its thumbnail (the slot is no longer its own then).
 */
export function claimFullImageSlot(giveUp: () => void): FullImageSlot | null {
  if (holders.size >= MAX_FULL_IMAGES) {
    let oldest: Holder | undefined
    for (const holder of holders) {
      if (!holder.visible && (!oldest || holder.hiddenAt < oldest.hiddenAt)) oldest = holder
    }
    if (!oldest) return null
    holders.delete(oldest)
    oldest.giveUp()
  }
  const holder: Holder = { visible: true, hiddenAt: 0, giveUp }
  holders.add(holder)
  return {
    setVisible(visible) {
      if (!holders.has(holder) || holder.visible === visible) return
      holder.visible = visible
      if (!visible) {
        holder.hiddenAt = ++clock
        notify()
      }
    },
    release() {
      if (holders.delete(holder)) notify()
    },
  }
}

/** Run `listener` whenever a slot may have come free; returns the unsubscribe. */
export function onFullImageSlotFree(listener: () => void): () => void {
  waiters.add(listener)
  return () => {
    waiters.delete(listener)
  }
}

/** Test hook: the slots held now. */
export function _fullImageSlotsHeld(): number {
  return holders.size
}
