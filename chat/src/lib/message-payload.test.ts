import { afterEach, describe, expect, it } from 'vitest'
import { Aad, EncryptionService } from './encryption'
import {
  decodeMessageContent,
  decodeMessagePayload,
  describeExtras,
  encodeMessagePayload,
  extrasOf,
  hasMessageExtras,
  referencedFileIds,
  sanitizeCitations,
} from './message-payload'
import { decryptMessageContent, encryptMessageContent, rowToMessage } from './utils/encryptionHelper'

const attachment = { file_id: 'f1', name: 'a.png', mime: 'image/png', size: 123, kind: 'image' as const, width: 10, height: 20 }

describe('decodeMessagePayload', () => {
  it('reads a plain-text message as text only', () => {
    expect(decodeMessagePayload('Hello <think>r</think>world')).toEqual({ v: 1, text: 'Hello <think>r</think>world' })
    expect(decodeMessageContent('plain')).toEqual({ content: 'plain' })
  })

  it('treats JSON without a v field (and non-object JSON) as text', () => {
    for (const text of ['{"text":"hi"}', '[1,2]', '42', '"quoted"', '{not json', '  { "a": 1 }']) {
      expect(decodeMessagePayload(text).text).toBe(text)
    }
  })

  it('reads a structured payload', () => {
    const plaintext = JSON.stringify({
      v: 1,
      text: 'look',
      attachments: [attachment],
      images: [{ file_id: 'g1', prompt: 'a cat', model: 'img-model', width: 64, height: 64, edit_of: 'f1' }],
      citations: [{ url: 'https://example.com', title: 'Example', snippet: 's' }],
      tools: [{ type: 'web_search', query: 'cats', status: 'done' }],
    })
    expect(decodeMessageContent(plaintext)).toEqual({
      content: 'look',
      attachments: [attachment],
      images: [{ file_id: 'g1', prompt: 'a cat', model: 'img-model', width: 64, height: 64, edit_of: 'f1' }],
      citations: [{ url: 'https://example.com', title: 'Example', snippet: 's' }],
      tools: [{ type: 'web_search', query: 'cats', status: 'done' }],
    })
  })

  it('drops malformed entries and defaults missing fields', () => {
    const decoded = decodeMessagePayload(JSON.stringify({
      v: 1,
      attachments: [null, { name: 'no id' }, { file_id: 'x', kind: 'weird' }],
      citations: [{ title: 'no url' }, { url: 'https://a.b' }],
      tools: [{ type: 'unknown' }, { type: 'generate_image', status: 'nope' }],
      images: 'not an array',
    }))
    expect(decoded.text).toBe('')
    expect(decoded.attachments).toEqual([{ file_id: 'x', name: 'file', mime: 'application/octet-stream', size: 0, kind: 'text' }])
    expect(decoded.citations).toEqual([{ url: 'https://a.b' }])
    expect(decoded.tools).toEqual([{ type: 'generate_image', status: 'error' }])
    expect(decoded.images).toBeUndefined()
  })
})

describe('encodeMessagePayload', () => {
  it('keeps a text-only message as plain text', () => {
    expect(encodeMessagePayload('just text')).toBe('just text')
    expect(encodeMessagePayload('just text', { attachments: [], citations: [] })).toBe('just text')
  })

  it('wraps text that would otherwise decode as a payload, so it round-trips', () => {
    const tricky = '{"v": 1, "text": "not really"}'
    const encoded = encodeMessagePayload(tricky)
    expect(encoded).not.toBe(tricky)
    expect(decodeMessagePayload(encoded).text).toBe(tricky)
  })

  it('encodes extras as JSON and round-trips them', () => {
    const encoded = encodeMessagePayload('hi', { attachments: [attachment], citations: [{ url: 'https://x.y', title: 'X' }] })
    expect(JSON.parse(encoded)).toEqual({ v: 1, text: 'hi', attachments: [attachment], citations: [{ url: 'https://x.y', title: 'X' }] })
    expect(decodeMessageContent(encoded)).toEqual({ content: 'hi', attachments: [attachment], citations: [{ url: 'https://x.y', title: 'X' }] })
  })

  it('stores a tool that was still running as an error', () => {
    const encoded = encodeMessagePayload('', { tools: [{ type: 'web_search', query: 'q', status: 'running' }] })
    expect(decodeMessagePayload(encoded).tools).toEqual([{ type: 'web_search', query: 'q', status: 'error' }])
  })
})

describe('payload helpers', () => {
  it('lists referenced files and describes text-less messages', () => {
    const extras = { attachments: [attachment, { ...attachment, file_id: 'f2', name: 'b.txt', kind: 'text' as const }], images: [{ file_id: 'g1', prompt: 'p', model: 'm' }] }
    expect(referencedFileIds(extras)).toEqual(['f1', 'f2', 'g1'])
    expect(hasMessageExtras(extras)).toBe(true)
    expect(hasMessageExtras({})).toBe(false)
    expect(describeExtras({ images: [{ file_id: 'g', prompt: '', model: '' }] })).toBe('Image')
    expect(describeExtras({ attachments: [attachment] })).toBe('Attachment: a.png')
    expect(describeExtras({})).toBeUndefined()
  })
})

describe('encrypt/decrypt message content', () => {
  afterEach(() => EncryptionService.clearCachedDek())

  async function cacheDek(userId: string) {
    const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    EncryptionService.cacheDek(userId, dek)
  }

  it('round-trips a structured message through the DEK', async () => {
    await cacheDek('u1')
    const creds = { userId: 'u1' }
    const encrypted = await encryptMessageContent('caption', { attachments: [attachment] }, creds, { chatId: 'c1', messageId: 'm1' })
    expect(encrypted.encryptedContent).not.toContain('caption')
    expect(encrypted.enc_version).toBe(3)
    const row = { id: 'm1', encrypted_content: encrypted.encryptedContent, iv: encrypted.iv, enc_version: 3 }
    const decoded = await decryptMessageContent(row, 'c1', creds)
    expect(decoded).toEqual({ content: 'caption', attachments: [attachment] })
    // Bound to its chat and id: served as another message, or in another chat, it doesn't decrypt.
    await expect(decryptMessageContent({ ...row, id: 'm2' }, 'c1', creds)).rejects.toBeDefined()
    await expect(decryptMessageContent(row, 'c2', creds)).rejects.toBeDefined()
    const message = rowToMessage({ ...row, sender: 'user', salt: '', timestamp: 't' }, 'c1', decoded)
    expect(message).toMatchObject({ id: 'm1', chatId: 'c1', content: 'caption', attachments: [attachment] })
  })

  it('decrypts a plain-text row as text', async () => {
    await cacheDek('u1')
    const encrypted = await EncryptionService.encryptMessage('old message', 'u1', Aad.message('c1', 'm1'))
    const decoded = await decryptMessageContent({ id: 'm1', encrypted_content: encrypted.encryptedContent, iv: encrypted.iv, enc_version: 3 }, 'c1', { userId: 'u1' })
    expect(decoded).toEqual({ content: 'old message' })
  })
})

describe('imported messages', () => {
  it('keeps the original time inside the payload, validated', () => {
    const encoded = encodeMessagePayload('hi', { imported: { created_at: '2026-01-02T03:04:05Z' } })
    expect(JSON.parse(encoded)).toMatchObject({ v: 1, text: 'hi', imported: { created_at: '2026-01-02T03:04:05Z' } })
    expect(decodeMessageContent(encoded)).toEqual({ content: 'hi', imported: { created_at: '2026-01-02T03:04:05Z' } })
    expect(extrasOf(decodeMessageContent(encoded))).toEqual({ imported: { created_at: '2026-01-02T03:04:05Z' } })
    for (const bad of [{ created_at: 'not a date' }, { created_at: 5 }, 'x', { created_at: 'x'.repeat(100) }]) {
      expect(decodeMessageContent(JSON.stringify({ v: 1, text: 't', imported: bad })).imported).toBeUndefined()
    }
  })
})

describe('live citation frames', () => {
  it('sanitizeCitations keeps http(s) links only and drops unknown fields', () => {
    expect(sanitizeCitations([
      { url: 'javascript:alert(1)', title: 'x' },
      { url: 'https://ok.example', title: 'ok', extra: 'dropped' },
      'nope',
    ])).toEqual([{ url: 'https://ok.example', title: 'ok' }])
    expect(sanitizeCitations('not an array')).toBeUndefined()
  })
})

describe('citation links', () => {
  it('keeps web links only', () => {
    const decoded = decodeMessageContent(JSON.stringify({
      v: 1, text: 't',
      citations: [{ url: 'javascript:alert(1)' }, { url: 'data:text/html,x' }, { url: 'HTTPS://ok.example/a' }, { url: 'http://also.example' }],
    }))
    expect(decoded.citations).toEqual([{ url: 'HTTPS://ok.example/a' }, { url: 'http://also.example' }])
  })
})
