/**
 * Extract <think>...</think> blocks from assistant message content.
 */

export interface ThinkingContentResult {
  thinkingContent: string
  cleanContent: string
  hasThinkingContent: boolean
  /**
   * True when the content ends inside an unterminated `<think>` block —
   * i.e. the model is still writing its reasoning. Combined with "this
   * message is streaming", this is the signal for reasoning-phase UI
   * (live-tail viewport, shimmer states). False the moment `</think>`
   * closes, even though the body may still be streaming.
   */
  hasOpenThink: boolean
}

export function extractThinkingContent(content: string): ThinkingContentResult {
  const thinkingParts: string[] = []
  const cleanParts: string[] = []
  let cursor = 0
  let hasIncompleteThink = false

  while (cursor < content.length) {
    const openIdx = content.indexOf('<think>', cursor)
    if (openIdx === -1) {
      cleanParts.push(content.substring(cursor))
      break
    }

    cleanParts.push(content.substring(cursor, openIdx))

    // Handle nested <think> tags by finding the matching </think>
    let depth = 1
    let searchFrom = openIdx + 7
    let closeIdx = -1

    while (depth > 0 && searchFrom < content.length) {
      const nextOpen = content.indexOf('<think>', searchFrom)
      const nextClose = content.indexOf('</think>', searchFrom)

      if (nextClose === -1) {
        break
      }

      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++
        searchFrom = nextOpen + 7
      } else {
        depth--
        if (depth === 0) {
          closeIdx = nextClose
        }
        searchFrom = nextClose + 8
      }
    }

    if (closeIdx === -1) {
      hasIncompleteThink = true
      const partial = content.substring(openIdx + 7).trim()
      if (partial) thinkingParts.push(partial)
      break
    }

    const inner = content.substring(openIdx + 7, closeIdx).trim()
    if (inner) thinkingParts.push(inner)
    cursor = closeIdx + 8
  }

  return {
    thinkingContent: thinkingParts.join('\n\n'),
    cleanContent: cleanParts.join('').trim(),
    hasThinkingContent: hasIncompleteThink || thinkingParts.length > 0,
    hasOpenThink: hasIncompleteThink,
  }
}

// Several views extract from the same content string, each scanning the
// full accumulated message per streaming advance. A small content-keyed
// cache makes the second and later lookups O(1) instead of O(message).
const THINKING_CACHE_MAX_ENTRIES = 64
const thinkingCache = new Map<string, ThinkingContentResult>()

/**
 * Cached variant of {@link extractThinkingContent}. Same result contract —
 * repeat calls with the same content string return the IDENTICAL result
 * object, so memo comparisons downstream stay referentially stable. The
 * cache is LRU-ish: hits are refreshed to most-recent, and inserts beyond
 * the cap evict the oldest entry.
 */
export function extractThinkingContentCached(content: string): ThinkingContentResult {
  const hit = thinkingCache.get(content)
  if (hit) {
    // Refresh recency — Map preserves insertion order, so delete+set moves
    // the entry to the back of the eviction queue.
    thinkingCache.delete(content)
    thinkingCache.set(content, hit)
    return hit
  }
  const result = extractThinkingContent(content)
  thinkingCache.set(content, result)
  if (thinkingCache.size > THINKING_CACHE_MAX_ENTRIES) {
    const oldest = thinkingCache.keys().next()
    if (!oldest.done) thinkingCache.delete(oldest.value)
  }
  return result
}
