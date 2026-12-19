import { describe, expect, it } from 'vitest'

import { extractThinkingContent, extractThinkingContentCached } from './thinkingContent'

describe('extractThinkingContent', () => {
  it('splits thinking and clean content', () => {
    const result = extractThinkingContent('<think>pondering</think>Hello there.')
    expect(result.thinkingContent).toBe('pondering')
    expect(result.cleanContent).toBe('Hello there.')
    expect(result.hasThinkingContent).toBe(true)
  })

  it('flags incomplete thinking blocks mid-stream', () => {
    const result = extractThinkingContent('<think>still going')
    expect(result.thinkingContent).toBe('still going')
    expect(result.cleanContent).toBe('')
    expect(result.hasThinkingContent).toBe(true)
  })

  it('returns no thinking for plain content', () => {
    const result = extractThinkingContent('Just a reply.')
    expect(result.thinkingContent).toBe('')
    expect(result.cleanContent).toBe('Just a reply.')
    expect(result.hasThinkingContent).toBe(false)
  })
})

describe('extractThinkingContentCached', () => {
  it('returns the identical result object on a cache hit', () => {
    const content = '<think>cached reasoning</think>The reply body.'
    const first = extractThinkingContentCached(content)
    const second = extractThinkingContentCached(content)
    expect(second).toBe(first)
  })

  it('matches the pure function output', () => {
    const content = '<think>a</think>b<think>c</think>d'
    expect(extractThinkingContentCached(content)).toEqual(extractThinkingContent(content))
  })

  it('evicts the oldest entry once the cap (64) is exceeded', () => {
    const firstKey = '<think>evict me</think>first entry'
    const first = extractThinkingContentCached(firstKey)
    // 64 further distinct inserts push the cache one past its cap, evicting
    // the oldest entry (firstKey).
    for (let i = 0; i < 64; i += 1) {
      extractThinkingContentCached(`filler content number ${i}`)
    }
    const recomputed = extractThinkingContentCached(firstKey)
    expect(recomputed).not.toBe(first)
    expect(recomputed).toEqual(first)
  })

  it('keeps recently-hit entries alive across inserts (LRU refresh)', () => {
    const hotKey = '<think>hot</think>stays cached'
    const hot = extractThinkingContentCached(hotKey)
    for (let i = 0; i < 40; i += 1) {
      extractThinkingContentCached(`lru filler ${i}`)
    }
    // Refresh recency, then keep inserting: total distinct inserts since the
    // refresh stays under the cap, so the hot entry must survive.
    expect(extractThinkingContentCached(hotKey)).toBe(hot)
    for (let i = 40; i < 80; i += 1) {
      extractThinkingContentCached(`lru filler ${i}`)
    }
    expect(extractThinkingContentCached(hotKey)).toBe(hot)
  })
})
