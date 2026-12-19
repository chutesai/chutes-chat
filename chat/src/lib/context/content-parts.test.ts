import { describe, expect, it } from 'vitest'

import {
  annotateImageHandles,
  capImageParts,
  contentText,
  countImages,
  historyHasImages,
  IMAGE_TOKEN_ESTIMATE,
  stripPrivatePartFields,
  textifyHistory,
} from './content-parts'
import { estimateTokenCount, FALLBACK_CHARS_PER_TOKEN, heuristicTokenCounter } from './tokens'
import { formatMessageForCount, getTokenCounts } from './trimming'

function dataUrl(raw = '\x89PNG fake image bytes', mime = 'image/png'): string {
  return `data:${mime};base64,${btoa(raw)}`
}

function img(url?: string, extra: Record<string, unknown> = {}) {
  return { type: 'image_url', image_url: { url: url ?? dataUrl() }, ...extra }
}

describe('content parts', () => {
  it('reads text and counts images', () => {
    const content = [{ type: 'text', text: 'hello' }, img(), { type: 'text', text: 'bye' }]
    expect(contentText(content)).toBe('hello\n[image]\nbye')
    expect(contentText('plain')).toBe('plain')
    expect(countImages(content)).toBe(1)
    expect(countImages('x')).toBe(0)
    expect(formatMessageForCount('user', content)).toBe('user: hello\n[image]\nbye')
  })

  it('keeps the newest images', () => {
    const history = [
      { role: 'user', content: [img('data:image/png;base64,AA=='), img('data:image/png;base64,BB==')] },
      { role: 'assistant', content: 'x' },
      { role: 'user', content: [img('data:image/png;base64,CC=='), { type: 'text', text: 't' }] },
    ]
    const capped = capImageParts(history, 2)
    expect(capped[0]?.content).toEqual([{ type: 'text', text: '[image]' }, img('data:image/png;base64,BB==')])
    expect(capped[2]).toEqual(history[2])
    expect(capped[1]).toBe(history[1])
  })

  it('annotates handles and strips file ids', () => {
    const messages = [
      { role: 'system', content: 's' },
      { role: 'user', content: [img('data:image/png;base64,AA==', { file_id: 'f1' })] },
      { role: 'assistant', content: [{ type: 'text', text: 'x' }, img('data:image/png;base64,BB==')] },
    ]
    const [annotated, handles] = annotateImageHandles(messages)
    expect(handles).toEqual({
      image1: { url: 'data:image/png;base64,AA==', file_id: 'f1' },
      image2: { url: 'data:image/png;base64,BB==', file_id: null },
    })
    const annotatedUser = annotated[1]?.content as Array<Record<string, unknown>>
    expect(annotatedUser[0]).toEqual({ type: 'text', text: '[Image handle: image1]' })
    const stripped = stripPrivatePartFields(annotated)
    expect('file_id' in ((stripped[1]?.content as Array<Record<string, unknown>>)[1] as object)).toBe(false)
    expect('file_id' in (annotatedUser[1] as object)).toBe(true)
  })

  it('adds the flat image estimate to token counts', () => {
    const history = [{ role: 'user', content: [{ type: 'text', text: 'abcd'.repeat(10) }, img(dataUrl('z'.repeat(40_000)))] }]
    const [counts, total] = getTokenCounts(heuristicTokenCounter, 'm', 'sys prompt', history, null)
    expect(counts).toHaveLength(2)
    const imageCount = counts?.[1] as number
    expect(imageCount).toBeGreaterThanOrEqual(IMAGE_TOKEN_ESTIMATE)
    expect(imageCount).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 20)
    expect(total).toBe((counts as number[]).reduce((sum, count) => sum + count, 0))
  })

  it('finds images and flattens part lists to text', () => {
    const history = [{ role: 'user', content: [{ type: 'text', text: 'see' }, img()] }, { role: 'assistant', content: 'ok' }]
    expect(historyHasImages(history)).toBe(true)
    expect(historyHasImages([{ role: 'user', content: 'no images' }])).toBe(false)
    expect(textifyHistory(history)).toEqual([{ role: 'user', content: 'see\n[image]' }, { role: 'assistant', content: 'ok' }])
  })
})

describe('heuristic token counts', () => {
  it('counts ~4 characters per token', () => {
    const text = 'some text that is long enough'
    expect(heuristicTokenCounter.single('model', text)).toBe(Math.floor(text.length / FALLBACK_CHARS_PER_TOKEN))
    expect(heuristicTokenCounter.single('model', '')).toBe(0)
    expect(heuristicTokenCounter.single('model', '   ')).toBe(0)
  })

  it('counts batches', () => {
    expect(heuristicTokenCounter.batch('model', ['abcd'.repeat(10), 'z', ''])).toEqual([10, 1, 0])
    expect(heuristicTokenCounter.batch('model', [])).toEqual([])
  })

  it('counts code points like Python len()', () => {
    expect(estimateTokenCount('😀😀😀😀')).toBe(1)
    expect(estimateTokenCount('😀😀😀😀😀😀😀😀')).toBe(2)
  })
})
