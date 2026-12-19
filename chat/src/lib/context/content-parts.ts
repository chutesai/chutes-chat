/**
 * OpenAI content-part arrays in the history: image caps, image handles, the
 * text view of parts, and the browser-only `file_id`.
 *
 * Token estimates count an image as `IMAGE_TOKEN_ESTIMATE` tokens, never by
 * the length of its data URL. Context trimming and the summarizer see an image
 * as `[image]` text.
 */

import { isDict, pyStr } from './py'

export const IMAGE_TOKEN_ESTIMATE = 1024
/** Image parts sent per request: the newest ones; older images become `[image]` text. */
export const MAX_IMAGE_PARTS = 4
export const IMAGE_PLACEHOLDER = '[image]'

export function isImagePart(part: unknown): boolean {
  return isDict(part) && part.type === 'image_url'
}

export function countImages(content: unknown): number {
  if (!Array.isArray(content)) return 0
  return content.filter(isImagePart).length
}

export function historyHasImages(history: readonly unknown[] | null | undefined): boolean {
  return (history ?? []).some((entry) => isDict(entry) && countImages(entry.content) > 0)
}

/** Plain text of a content value: strings as-is, part lists as their text parts with each image as `imageText`. */
export function contentText(content: unknown, imageText: string = IMAGE_PLACEHOLDER): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const pieces: string[] = []
    for (const part of content) {
      if (!isDict(part)) continue
      if (part.type === 'text' && typeof part.text === 'string') pieces.push(part.text)
      else if (part.type === 'image_url') pieces.push(imageText)
    }
    return pieces.filter((piece) => piece).join('\n')
  }
  if (content === null || content === undefined) return ''
  return pyStr(content)
}

/** Keep the newest `maxImages` image parts; older ones become `[image]` text parts. Untouched entries keep their identity. */
export function capImageParts<T>(history: readonly T[] | null | undefined, maxImages: number = MAX_IMAGE_PARTS): T[] {
  let remaining = maxImages
  const cappedReversed: T[] = []
  const entries = history ?? []
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as T
    const content = isDict(entry) ? entry.content : undefined
    if (!Array.isArray(content) || !countImages(content)) {
      cappedReversed.push(entry)
      continue
    }
    const partsReversed: unknown[] = []
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const part = content[j]
      if (isImagePart(part)) {
        if (remaining > 0) {
          remaining -= 1
          partsReversed.push(part)
        } else {
          partsReversed.push({ type: 'text', text: IMAGE_PLACEHOLDER })
        }
      } else {
        partsReversed.push(part)
      }
    }
    cappedReversed.push({ ...(entry as Record<string, unknown>), content: partsReversed.reverse() } as T)
  }
  return cappedReversed.reverse()
}

/** The history with every part list flattened to text (images as `[image]`). */
export function textifyHistory<T>(history: readonly T[] | null | undefined): T[] {
  return (history ?? []).map((entry) => (
    isDict(entry) && Array.isArray(entry.content)
      ? ({ ...entry, content: contentText(entry.content) } as T)
      : entry
  ))
}

/** The messages as sent upstream: `file_id` removed from image parts. */
export function stripPrivatePartFields<T>(messages: readonly T[]): T[] {
  return messages.map((entry) => {
    const content = isDict(entry) ? entry.content : undefined
    if (!Array.isArray(content) || !content.some((part) => isDict(part) && 'file_id' in part)) return entry
    return {
      ...(entry as Record<string, unknown>),
      content: content.map((part) => {
        if (!isDict(part)) return part
        return Object.fromEntries(Object.entries(part).filter(([key]) => key !== 'file_id'))
      }),
    } as T
  })
}

export interface ImageHandle {
  url: string
  file_id: string | null
}

/**
 * Name every image the model can see (`image1`, `image2`, ... in conversation
 * order) with an `[Image handle: imageN]` text part right before it, so
 * `generate_image` can reference one in `input_images`. Returns the annotated
 * messages and `{handle: {url, file_id}}`.
 */
export function annotateImageHandles<T>(messages: readonly T[]): [T[], Record<string, ImageHandle>] {
  const handles: Record<string, ImageHandle> = {}
  let handleCount = 0
  const annotated = messages.map((entry) => {
    const content = isDict(entry) ? entry.content : undefined
    if (!Array.isArray(content) || !countImages(content)) return entry
    const parts: unknown[] = []
    for (const part of content) {
      if (isImagePart(part)) {
        handleCount += 1
        const handle = `image${handleCount}`
        const imagePart = part as Record<string, unknown>
        const imageUrl = isDict(imagePart.image_url) ? imagePart.image_url : {}
        handles[handle] = {
          url: imageUrl.url as string,
          file_id: (imagePart.file_id as string | undefined) ?? null,
        }
        parts.push({ type: 'text', text: `[Image handle: ${handle}]` })
      }
      parts.push(part)
    }
    return { ...(entry as Record<string, unknown>), content: parts } as T
  })
  return [annotated, handles]
}
