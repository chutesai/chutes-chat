import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createSmoothedReveal } from './streamReveal'

describe('createSmoothedReveal', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // One release tick is scheduled every 24ms (DELAY_IN_MS); advancing in
  // 25ms slices guarantees exactly one tick per step.
  const advanceTicks = (n: number) => {
    for (let i = 0; i < n; i++) vi.advanceTimersByTime(25)
  }

  it('releases word-boundary chunks and converges on the full target', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    const target = 'alpha beta gamma delta epsilon '
    reveal.push(target)
    advanceTicks(10)

    expect(applied[applied.length - 1]).toBe(target)
    // Word cadence: every intermediate reveal ends at a word boundary
    // (trailing whitespace), and each step grows the visible prefix.
    for (let i = 0; i < applied.length; i++) {
      expect(target.startsWith(applied[i])).toBe(true)
      expect(applied[i].endsWith(' ')).toBe(true)
      if (i > 0) expect(applied[i].length).toBeGreaterThan(applied[i - 1].length)
    }
    // 5 words → 5 single-word releases (backlog stays under the cap).
    expect(applied.length).toBe(5)
  })

  it('holds a partial word until more content or a flush arrives', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    reveal.push('hello wor')
    advanceTicks(5)
    // Only the whitespace-terminated first word is released; "wor" is held.
    expect(applied).toEqual(['hello '])

    reveal.push('hello world and more ')
    advanceTicks(5)
    expect(applied[applied.length - 1]).toBe('hello world and more ')
  })

  it('caps display lag: a huge burst catches up within the backlog cap on one tick', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    const target = 'word '.repeat(10_000) // 50k chars
    reveal.push(target)
    advanceTicks(1)

    expect(applied.length).toBe(1)
    // MAX_BACKLOG_CHARS = 320: the single write must land within the cap.
    expect(target.length - applied[0].length).toBeLessThanOrEqual(320)
  })

  it('releases CJK text without whitespace via Intl.Segmenter', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    const target = '这是一段没有空格的中文文本它需要分词器才能平滑显示这是一段没有空格的中文文本'
    reveal.push(target)
    advanceTicks(200)

    // Progressive segment-boundary releases while streaming...
    expect(applied.length).toBeGreaterThan(1)
    expect(target.startsWith(applied[applied.length - 1])).toBe(true)
    expect(applied[applied.length - 1].length).toBeGreaterThan(target.length / 2)
    // ...and the held tail segment lands on the end-of-stream flush,
    // exactly like a trailing partial word in space-delimited text.
    reveal.flushNow()
    expect(applied[applied.length - 1]).toBe(target)
  })

  it('flushNow applies the full target synchronously and stops the loop', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    reveal.push('hello world, this is a longer sentence for the reveal loop')
    advanceTicks(1)
    const before = applied.length
    reveal.flushNow()
    expect(applied[applied.length - 1]).toBe('hello world, this is a longer sentence for the reveal loop')
    advanceTicks(10)
    expect(applied.length).toBe(before + 1)
  })

  it('cancel stops without applying anything further', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    reveal.push('some content that should never fully appear '.repeat(10))
    reveal.cancel()
    advanceTicks(20)
    expect(applied.length).toBe(0)

    reveal.push('more ')
    advanceTicks(5)
    expect(applied.length).toBe(0)
  })

  it('stops permanently when apply returns false (chat switched away)', () => {
    let calls = 0
    const reveal = createSmoothedReveal(() => {
      calls++
      return false
    })

    reveal.push('abcdefghij '.repeat(100))
    advanceTicks(20)
    expect(calls).toBe(1)
  })

  it('clamps the reveal when the target shrinks (content rewritten)', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    reveal.push('aaa '.repeat(2000))
    advanceTicks(2)
    reveal.push('short final ')
    advanceTicks(10)
    expect(applied[applied.length - 1]).toBe('short final ')
  })

  it('flushNow applies a shrunken target even when the reveal is already clamped to its end', () => {
    const applied: string[] = []
    const reveal = createSmoothedReveal((visible) => {
      applied.push(visible)
      return true
    })

    reveal.push('aaa '.repeat(2000))
    advanceTicks(2)
    reveal.push('short final')
    reveal.flushNow()
    expect(applied[applied.length - 1]).toBe('short final')
  })

  it('never splits a surrogate pair at a release boundary', () => {
    const reveal = createSmoothedReveal((visible) => {
      const lastCode = visible.charCodeAt(visible.length - 1)
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
      return true
    })

    // No whitespace at all → segmenter path; emoji are surrogate pairs.
    reveal.push('🎲🎯🎨🎭🎪'.repeat(60))
    advanceTicks(400)
  })
})
