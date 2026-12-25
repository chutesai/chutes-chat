/**
 * The `/send` history with attachments. Each entry's `content` is a string
 * or OpenAI content parts:
 *
 * - text, markdown, CSV, JSON and code files: `[Attached file: name]` and a
 *   fenced block (≤ 100 KB per file); PDFs the same with their extracted
 *   text (≤ 200 KB), with a note when truncated;
 * - images: `image_url` parts with `data:` URLs (and their `file_id`), for
 *   the 4 most recent images in the history only, and only when the model
 *   takes image input, named in the text as `[Attached image: name]` (the
 *   server never learns file names); every other image becomes
 *   `[image: name]` text;
 * - a generated image in a reply is `[image: <prompt>]` text (models
 *   only see images in user turns).
 *
 * Messages without attachments or images come out exactly as
 * `buildMessageHistory` (lib/message-history.ts) makes them.
 */

import { resolveAttachmentText, resolveImageDataUrl } from './attachments'
import { stripReasoningForHistory } from './message-history'
import type { MessageAttachment, MessageImage } from './message-payload'
import type { Message, ModelInfo } from './types'
import { modelSupportsImages } from './types'
import type { EncryptionCredentials } from './utils/encryptionHelper'

export type ContentPart =
  | { type: 'text'; text: string }
  /**
   * `file_id` (the encrypted file it came from) never goes upstream: the
   * server turns it into `edit_of` when the model edits that image.
   */
  | { type: 'image_url'; image_url: { url: string }; file_id?: string }

export interface SendHistoryEntry {
  id?: string
  role: 'user' | 'assistant' | 'system'
  content: string | ContentPart[]
}

export const MAX_HISTORY_IMAGES = 4

export interface PendingMessage {
  id?: string
  content: string
  attachments?: MessageAttachment[]
}

interface Source {
  id?: string
  sender: 'user' | 'assistant'
  content: string
  attachments?: MessageAttachment[]
  images?: MessageImage[]
}

export interface SendHistoryResolvers {
  text: (attachment: MessageAttachment) => Promise<{ text: string; truncated: boolean } | null>
  image: (attachment: MessageAttachment) => Promise<string | null>
}

export function defaultResolvers(creds: EncryptionCredentials): SendHistoryResolvers {
  return {
    text: (attachment) => resolveAttachmentText(attachment, creds),
    image: (attachment) => resolveImageDataUrl(attachment.file_id, attachment.mime, creds),
  }
}

/** A Markdown fence longer than any backtick run inside the text. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length))
  return '`'.repeat(longest + 1)
}

export function fileBlock(name: string, text: string, truncated: boolean, kind: MessageAttachment['kind']): string {
  const fence = fenceFor(text)
  const note = truncated
    ? `\n[${kind === 'pdf' ? 'The PDF text was truncated to its first 200 KB.' : 'The file was truncated to its first 100 KB.'}]`
    : ''
  return `[Attached file: ${name}]\n${fence}\n${text}\n${fence}${note}`
}

export function imagePlaceholder(label: string): string {
  return `[image: ${label}]`
}

function generatedImagesText(images: MessageImage[] | undefined): string {
  return (images ?? []).map((image) => (image.mime?.startsWith('video/')
    ? `[video: ${image.prompt?.trim() || 'generated video'}]`
    : imagePlaceholder(image.prompt?.trim() || 'generated image'))).join('\n')
}

function joinText(...pieces: Array<string | undefined>): string {
  return pieces.filter((p): p is string => Boolean(p && p.trim())).join('\n\n')
}

/** Ids of the image attachments sent as image parts: the most recent N, newest first. */
function selectImages(sources: Source[], supportsImages: boolean): Set<string> {
  const selected = new Set<string>()
  if (!supportsImages) return selected
  for (let i = sources.length - 1; i >= 0 && selected.size < MAX_HISTORY_IMAGES; i -= 1) {
    const source = sources[i]
    if (source.sender !== 'user') continue
    const images = (source.attachments ?? []).filter((a) => a.kind === 'image')
    for (let j = images.length - 1; j >= 0 && selected.size < MAX_HISTORY_IMAGES; j -= 1) {
      selected.add(`${i}:${images[j].file_id}`)
    }
  }
  return selected
}

/**
 * Build the `/send` (and continue/reroll) history. Async because older
 * attachments may need decrypting.
 */
export async function buildSendHistory(options: {
  messages: Message[]
  stripReasoning?: boolean
  pendingUserMessage?: PendingMessage | null
  supportsImages: boolean
  resolvers: SendHistoryResolvers | null
}): Promise<SendHistoryEntry[]> {
  const sources: Source[] = options.messages.map((m) => ({
    id: m.id, sender: m.sender, content: m.content, attachments: m.attachments, images: m.images,
  }))
  const pending = options.pendingUserMessage
  if (pending && (pending.content || pending.attachments?.length)) {
    sources.push({ id: pending.id, sender: 'user', content: pending.content, attachments: pending.attachments })
  }
  const selected = selectImages(sources, options.supportsImages)

  return Promise.all(sources.map(async (source, index): Promise<SendHistoryEntry> => {
    if (source.sender === 'assistant') {
      const text = options.stripReasoning ? stripReasoningForHistory(source.content) : source.content
      const content = source.images?.length ? joinText(text, generatedImagesText(source.images)) : text
      return { id: source.id, role: 'assistant', content }
    }
    const attachments = source.attachments ?? []
    if (attachments.length === 0 || !options.resolvers) {
      const placeholders = attachments.map((a) => (a.kind === 'image' ? imagePlaceholder(a.name) : `[Attached file: ${a.name}]`))
      return { id: source.id, role: 'user', content: placeholders.length ? joinText(...placeholders, source.content) : source.content }
    }
    const resolvers = options.resolvers
    const blocks = await Promise.all(attachments.map(async (attachment) => {
      if (attachment.kind === 'image') {
        if (!selected.has(`${index}:${attachment.file_id}`)) return { text: imagePlaceholder(attachment.name) }
        const url = await resolvers.image(attachment)
        return url
          ? { image: url, fileId: attachment.file_id, text: `[Attached image: ${attachment.name}]` }
          : { text: imagePlaceholder(`${attachment.name} (no longer available)`) }
      }
      const content = await resolvers.text(attachment)
      return content
        ? { text: fileBlock(attachment.name, content.text, content.truncated, attachment.kind) }
        : { text: `[Attached file: ${attachment.name} (no longer available)]` }
    }))
    const text = joinText(...blocks.map((b) => b.text), source.content)
    const imageParts: ContentPart[] = blocks
      .filter((b): b is { image: string; fileId: string; text: string } => 'image' in b && Boolean(b.image))
      .map((b) => ({ type: 'image_url', image_url: { url: b.image }, file_id: b.fileId }))
    if (imageParts.length === 0) return { id: source.id, role: 'user', content: text }
    return {
      id: source.id,
      role: 'user',
      content: [...(text ? [{ type: 'text' as const, text }] : []), ...imageParts],
    }
  }))
}

/**
 * For `/messages/summarize`: attachments as `[Attached file: name]` /
 * `[image: name]` text and generated images as `[image: prompt]`, so the
 * summary history stays plain strings.
 */
export function withAttachmentPlaceholders(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (!message.attachments?.length && !message.images?.length) return message
    const placeholders = (message.attachments ?? []).map((a) => (a.kind === 'image' ? imagePlaceholder(a.name) : `[Attached file: ${a.name}]`))
    const content = message.sender === 'assistant'
      ? joinText(message.content, generatedImagesText(message.images))
      : joinText(...placeholders, message.content)
    return { ...message, content }
  })
}

/**
 * Why a send with these attachments can't go to this model, or null. Image
 * parts need `image` in the model's input modalities; the composer blocks
 * the send and shows this.
 */
export function imageInputBlockReason(
  model: Pick<ModelInfo, 'id' | 'name' | 'input_modalities'> | null | undefined,
  attachments: ReadonlyArray<Pick<MessageAttachment, 'kind'>>,
): string | null {
  if (!attachments.some((a) => a.kind === 'image')) return null
  if (modelSupportsImages(model)) return null
  const name = model?.name || model?.id || 'This model'
  return `${name} can't read images. Remove the image${attachments.filter((a) => a.kind === 'image').length > 1 ? 's' : ''} or pick a model that accepts images.`
}
