import { describe, expect, it, vi } from 'vitest'
import type { MessageAttachment } from './message-payload'
import {
  buildSendHistory,
  fileBlock,
  imageInputBlockReason,
  MAX_HISTORY_IMAGES,
  withAttachmentPlaceholders,
  type SendHistoryResolvers,
} from './send-history'
import type { Message } from './types'

const image = (id: string, name = `${id}.png`): MessageAttachment => ({ file_id: id, name, mime: 'image/png', size: 10, kind: 'image' })
const textFile = (id: string, name: string): MessageAttachment => ({ file_id: id, name, mime: 'text/plain', size: 10, kind: 'text' })
const pdf = (id: string, name: string): MessageAttachment => ({ file_id: id, name, mime: 'application/pdf', size: 10, kind: 'pdf' })

function msg(id: string, sender: 'user' | 'assistant', content: string, extra: Partial<Message> = {}): Message {
  return { id, chatId: 'c', sender, content, timestamp: 't', ...extra }
}

function resolvers(overrides: Partial<SendHistoryResolvers> = {}): SendHistoryResolvers {
  return {
    text: vi.fn(async (a: MessageAttachment) => ({ text: `contents of ${a.name}`, truncated: false })),
    image: vi.fn(async (a: MessageAttachment) => `data:image/png;base64,${a.file_id}`),
    ...overrides,
  }
}

describe('buildSendHistory', () => {
  it('sends messages without attachments as plain text (reasoning stripped)', async () => {
    const history = await buildSendHistory({
      messages: [msg('u1', 'user', 'hi'), msg('a1', 'assistant', '<think>x</think>hello')],
      stripReasoning: true,
      pendingUserMessage: { id: 'u2', content: 'next' },
      supportsImages: true,
      resolvers: resolvers(),
    })
    expect(history).toEqual([
      { id: 'u1', role: 'user', content: 'hi' },
      { id: 'a1', role: 'assistant', content: 'hello' },
      { id: 'u2', role: 'user', content: 'next' },
    ])
  })

  it('sends only the 4 most recent images as image parts; older ones become [image: name]', async () => {
    const r = resolvers()
    const history = await buildSendHistory({
      messages: [
        msg('u1', 'user', 'first', { attachments: [image('i1'), image('i2')] }),
        msg('a1', 'assistant', 'ok'),
        msg('u2', 'user', 'second', { attachments: [image('i3')] }),
        msg('a2', 'assistant', 'ok'),
      ],
      pendingUserMessage: { id: 'u3', content: 'third', attachments: [image('i4'), image('i5')] },
      supportsImages: true,
      resolvers: r,
    })
    expect(MAX_HISTORY_IMAGES).toBe(4)
    // i1 is the fifth-newest image: text only.
    expect(history[0]).toEqual({
      id: 'u1',
      role: 'user',
      content: [
        { type: 'text', text: '[image: i1.png]\n\n[Attached image: i2.png]\n\nfirst' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,i2' }, file_id: 'i2' },
      ],
    })
    expect(history[2].content).toEqual([
      { type: 'text', text: '[Attached image: i3.png]\n\nsecond' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,i3' }, file_id: 'i3' },
    ])
    expect(history[4].content).toEqual([
      { type: 'text', text: '[Attached image: i4.png]\n\n[Attached image: i5.png]\n\nthird' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,i4' }, file_id: 'i4' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,i5' }, file_id: 'i5' },
    ])
    expect(r.image).toHaveBeenCalledTimes(4)
  })

  it('sends no image parts to a model without image input', async () => {
    const r = resolvers()
    const history = await buildSendHistory({
      messages: [],
      pendingUserMessage: { id: 'u1', content: 'what is this', attachments: [image('i1', 'cat.png')] },
      supportsImages: false,
      resolvers: r,
    })
    expect(history).toEqual([{ id: 'u1', role: 'user', content: '[image: cat.png]\n\nwhat is this' }])
    expect(r.image).not.toHaveBeenCalled()
  })

  it('inlines text files and PDF text as fenced blocks, with a note when truncated', async () => {
    const r = resolvers({
      text: vi.fn(async (a: MessageAttachment) => (a.kind === 'pdf'
        ? { text: 'pdf words', truncated: true }
        : { text: 'a,b\n1,2', truncated: false })),
    })
    const history = await buildSendHistory({
      messages: [],
      pendingUserMessage: { id: 'u1', content: 'summarize', attachments: [textFile('t1', 'data.csv'), pdf('p1', 'paper.pdf')] },
      supportsImages: true,
      resolvers: r,
    })
    expect(history[0].content).toBe(
      '[Attached file: data.csv]\n```\na,b\n1,2\n```\n\n'
      + '[Attached file: paper.pdf]\n```\npdf words\n```\n[The PDF text was truncated to its first 200 KB.]\n\n'
      + 'summarize',
    )
  })

  it('uses a longer fence when the file contains backticks, and notes files that are gone', async () => {
    expect(fileBlock('x.md', 'has ``` inside', false, 'text')).toBe('[Attached file: x.md]\n````\nhas ``` inside\n````')
    const history = await buildSendHistory({
      messages: [],
      pendingUserMessage: { id: 'u1', content: '', attachments: [textFile('t1', 'gone.txt'), image('i1', 'gone.png')] },
      supportsImages: true,
      resolvers: resolvers({ text: async () => null, image: async () => null }),
    })
    expect(history[0].content).toBe('[Attached file: gone.txt (no longer available)]\n\n[image: gone.png (no longer available)]')
  })

  it('describes generated images in replies as text', async () => {
    const history = await buildSendHistory({
      messages: [msg('a1', 'assistant', '', { images: [{ file_id: 'g1', prompt: 'a red fox', model: 'img' }] })],
      supportsImages: true,
      resolvers: resolvers(),
    })
    expect(history).toEqual([{ id: 'a1', role: 'assistant', content: '[image: a red fox]' }])
  })
})

describe('withAttachmentPlaceholders', () => {
  it('turns attachments and generated images into text for summaries', () => {
    const out = withAttachmentPlaceholders([
      msg('u1', 'user', 'look', { attachments: [image('i1', 'cat.png'), textFile('t1', 'a.txt')] }),
      msg('a1', 'assistant', 'here', { images: [{ file_id: 'g1', prompt: 'dog', model: 'm' }] }),
      msg('u2', 'user', 'plain'),
    ])
    expect(out.map((m) => m.content)).toEqual(['[image: cat.png]\n\n[Attached file: a.txt]\n\nlook', 'here\n\n[image: dog]', 'plain'])
  })
})

describe('imageInputBlockReason', () => {
  it('blocks images for a text-only model and explains', () => {
    expect(imageInputBlockReason({ id: 'm', name: 'Text Model', input_modalities: ['text'] }, [{ kind: 'image' }]))
      .toBe("Text Model can't read images. Remove the image or pick a model that accepts images.")
    expect(imageInputBlockReason({ id: 'm', input_modalities: ['text', 'image'] }, [{ kind: 'image' }])).toBeNull()
    expect(imageInputBlockReason({ id: 'm', input_modalities: ['text'] }, [{ kind: 'pdf' }, { kind: 'text' }])).toBeNull()
    expect(imageInputBlockReason(undefined, [{ kind: 'image' }, { kind: 'image' }])).toMatch(/Remove the images/)
  })
})
