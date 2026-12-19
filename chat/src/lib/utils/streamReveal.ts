/**
 * Smoothed reveal for streamed text.
 *
 * The smoothing of the Vercel AI SDK's `smoothStream` transform
 * (https://ai-sdk.dev/docs/reference/ai-sdk-core/smooth-stream), on the
 * client: buffer the raw network chunks and re-emit them as word-boundary
 * chunks on a fixed delay. LLM chunks arrive in bursts (provider batching,
 * network buffering), so applying "everything that arrived" makes the text
 * advance in irregular lumps; word-cadence release reads as one steady
 * typing rhythm instead. The word detection reuses smoothStream's own
 * chunking regex (`/\S+\s+/m`), with `Intl.Segmenter` as the fallback for
 * text that doesn't delimit words with spaces (CJK) — the SDK's documented
 * recommendation for those languages.
 *
 * One deliberate divergence: `smoothStream` runs server-side inside a
 * TransformStream, so a fast producer is simply backpressured. A client
 * can't backpressure the SSE, so this adds the equivalent guard on the
 * consumer side: when the unrevealed backlog exceeds MAX_BACKLOG_CHARS,
 * a tick releases as many whole words as needed to get back under the cap
 * (still a single store write). Display can therefore never trail the wire
 * by more than the cap.
 *
 * Cadence is time-based (matching the SDK), not per animation frame: on a
 * 240Hz display a per-RAF loop writes to the store 240x/s, and every write
 * is a React commit + row relayout + virtualizer measurement. ~40 writes/s
 * looks identical (word arrival saturates perception around 20-30Hz) at a
 * sixth of the main-thread cost.
 *
 * Contract with callers:
 *  - `push(target)`  — full accumulated content arrived; never applies
 *                      synchronously.
 *  - `flushNow()`    — synchronously apply the FULL target (abort /
 *                      keep-partial path), then stop.
 *  - `cancel()`      — stop without applying (node removal paths).
 *  - `apply` returning `false` cancels the loop (chat switched away).
 *
 * Content is treated as append-mostly: every tick slices the latest target,
 * so if already-revealed text is rewritten the correction lands on the next
 * tick; a target shorter than the revealed length clamps the reveal.
 */

/** smoothStream's word-chunking regex, verbatim. */
const WORD_CHUNK = /\S+\s+/m

/**
 * Delay between word releases. The SDK default is 10ms; below ~15ms the
 * pacing is invisible and the extra store writes are pure overhead.
 * 24ms ≈ 40 releases/s.
 */
const DELAY_IN_MS = 24

/**
 * Backpressure stand-in: maximum unrevealed backlog, in characters, that a
 * tick may leave behind (~2-3 sentences). Bounds display latency behind the
 * wire to roughly MAX_BACKLOG_CHARS / typical-char-rate regardless of how
 * bursty the provider is.
 */
const MAX_BACKLOG_CHARS = 320

let segmenter: Intl.Segmenter | null | undefined
const getSegmenter = (): Intl.Segmenter | null => {
  if (segmenter === undefined) {
    segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? new Intl.Segmenter(undefined, { granularity: 'word' })
      : null
  }
  return segmenter
}

/**
 * Index (exclusive) of the next releasable boundary in `pending` at or
 * after `minIndex`, or 0 to hold the tail (partial word — wait for more
 * content or a flush). `minIndex === 0` asks for the first natural chunk;
 * `minIndex > 0` is the catch-up path (see MAX_BACKLOG_CHARS), which wants
 * the first boundary that clears the backlog in one release.
 *
 * A regex boundary always ends on whitespace and a segmenter boundary is a
 * word edge, so a release can never split a word or a surrogate pair —
 * regardless of where `minIndex` lands.
 */
const nextBoundary = (pending: string, minIndex: number): number => {
  const match = WORD_CHUNK.exec(minIndex > 0 ? pending.slice(minIndex) : pending)
  if (match) return minIndex + match.index + match[0].length
  // No whitespace boundary ahead. Space-delimited text holds its partial
  // tail word (smoothStream behavior), but text that doesn't delimit words
  // with spaces (CJK) would stall forever on the regex — use
  // Intl.Segmenter word edges instead, per the SDK's CJK guidance. A
  // complete segment exists iff its end lands before the end of `pending`
  // (the final segment may still be growing).
  const seg = getSegmenter()
  if (seg) {
    const containing = seg.segment(pending).containing(Math.min(minIndex, pending.length - 1))
    if (containing) {
      const end = containing.index + containing.segment.length
      if (end < pending.length) return end
    }
  }
  // Tail segment reached: under backlog pressure release everything rather
  // than trailing unboundedly; otherwise hold.
  return minIndex > 0 ? pending.length : 0
}

export interface SmoothedReveal {
  push(target: string): void
  flushNow(): void
  cancel(): void
}

export function createSmoothedReveal(apply: (visible: string) => boolean): SmoothedReveal {
  let target = ''
  let revealed = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  // Set when a push clamped the reveal (the target shrank below the
  // revealed length: the accumulated content was rewritten). The revealed
  // length is then already at the target's end, so the release loop would
  // otherwise see nothing to do and never overwrite the stale longer text.
  let needsReapply = false

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleTick = () => {
    if (timer !== undefined || cancelled) return
    timer = setTimeout(tick, DELAY_IN_MS)
  }

  const tick = () => {
    timer = undefined
    if (cancelled) return

    const pending = target.slice(revealed)
    let releaseLength = pending.length > 0 ? nextBoundary(pending, 0) : 0

    if (releaseLength === 0) {
      if (needsReapply) {
        needsReapply = false
        if (!apply(target.slice(0, revealed))) cancelled = true
      }
      // Partial word held back — the next push re-schedules.
      return
    }

    // Catch-up (see MAX_BACKLOG_CHARS): when one word isn't enough to keep
    // the backlog bounded, jump the release straight to the first boundary
    // that clears the cap. Still a single store write.
    const minRelease = pending.length - MAX_BACKLOG_CHARS
    if (releaseLength < minRelease) {
      releaseLength = nextBoundary(pending, minRelease)
    }

    revealed += releaseLength
    needsReapply = false
    if (!apply(target.slice(0, revealed))) {
      cancelled = true
      return
    }
    if (revealed < target.length) scheduleTick()
  }

  return {
    push(nextTarget: string) {
      if (cancelled) return
      if (nextTarget.length < revealed) {
        revealed = nextTarget.length
        needsReapply = true
      }
      target = nextTarget
      scheduleTick()
    },
    flushNow() {
      if (cancelled) return
      clearTimer()
      // `needsReapply` covers the shrink-clamp case: revealed already equals
      // the (shorter) target length, but the node still shows the stale
      // longer text, so the full target must be applied anyway.
      if (revealed < target.length || needsReapply) {
        revealed = target.length
        needsReapply = false
        apply(target)
      }
      cancelled = true
    },
    cancel() {
      clearTimer()
      cancelled = true
    },
  }
}
