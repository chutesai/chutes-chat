/**
 * Branch-switch scroll anchor: module-level coordination so the branch
 * navigator (components/chat/branch-navigator.tsx, deep in the chat tree)
 * can hand a pre-switch viewport snapshot to the ChatMessageList (which
 * owns the scroll container) without prop-drilling or extra context.
 *
 * When the user switches the sibling of a long message, the virtualizer
 * re-measures the new sibling's row and every row below it shifts. The
 * browser's native scroll anchoring can't help: rows are positioned with
 * absolute `transform: translateY`, which disables the heuristic that picks
 * an anchor element. Without this module, switching branches moves the
 * screen instead of adjusting to the message's length.
 *
 * Contract: the navigator records the `messageId` of the sibling it's
 * switching to plus the current viewport-relative top of the row that
 * was clicked. After messageIds updates, ChatMessageList finds the
 * new row by `data-message-id`, reads its current viewport top, and
 * adjusts `scrollTop` by the delta so the row visually stays put.
 *
 * The receiver's layout effect fires on every messageIds/structural change,
 * not just the one the branch switch produces (a sibling lazy-load can bump
 * structuralVersion between the swipe and the switch applying). Consuming
 * on those passes would discard the snapshot before the newly active row
 * renders. `consume` therefore only clears (and returns) the pending anchor
 * when the consumer's own container holds the anchor's row
 * (`data-message-id` scoped to the caller-supplied element: a document-wide
 * query could match a row another surface rendered and use up the anchor
 * before this consumer renders it); otherwise it stays pending for the pass
 * that does render it. An anchor from a switch that never rendered its row
 * (a failed activate) expires after {@link ANCHOR_TTL_MS}, so it can't jump
 * the scroll position later when the row appears through an unrelated
 * branch change.
 */
export type BranchSwitchAnchor = {
  messageId: string
  /** `getBoundingClientRect().top` of the row at click time (viewport-relative). */
  viewportTop: number
}

/** How long a recorded anchor stays eligible for consumption: long enough
 * for a slow branch activation (network round trip + re-render), short
 * enough that a stale snapshot can't apply to an unrelated later render of
 * the same row. */
const ANCHOR_TTL_MS = 10_000

let pending: (BranchSwitchAnchor & { recordedAt: number }) | null = null

export function setBranchSwitchAnchor(anchor: BranchSwitchAnchor | null): void {
  pending = anchor ? { ...anchor, recordedAt: Date.now() } : null
}

export function consumeBranchSwitchAnchor(container: ParentNode): BranchSwitchAnchor | null {
  if (!pending) return null
  if (Date.now() - pending.recordedAt > ANCHOR_TTL_MS) {
    pending = null
    return null
  }
  // Only consume when the newly active row is rendered inside the
  // consumer's container: the receiver queries the same attribute on the
  // same element right after this call, so "present in this container" is
  // exactly the condition under which the snapshot can be applied.
  const rendered = container.querySelector(
    `[data-message-id="${CSS.escape(pending.messageId)}"]`,
  )
  if (!rendered) return null
  const { messageId, viewportTop } = pending
  pending = null
  return { messageId, viewportTop }
}
