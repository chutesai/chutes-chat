import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./file-upload', () => ({
  MAX_FILE_BYTES: 25 * 1024 * 1024,
  uploadEncryptedFile: vi.fn(async (input: { metadata: { name: string } }) => ({
    file_id: `file-${input.metadata.name}`,
    thumbnail_id: input.metadata.name.endsWith('.png') || input.metadata.name.endsWith('.pdf') ? `thumb-${input.metadata.name}` : undefined,
    metadata: input.metadata,
  })),
}))
vi.mock('./media', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./media')>()
  return {
    truncateUtf8: actual.truncateUtf8,
    inspectImage: vi.fn(async () => ({ width: 640, height: 480, thumbnail: { bytes: new Uint8Array([1]), width: 256, height: 192 } })),
    imageDataUrlForModel: vi.fn(async (bytes: Uint8Array, mime: string) => `data:${mime};base64,AAAA`),
    extractPdf: vi.fn(async () => ({ text: 'page one\n\npage two', truncated: false, pageCount: 2, thumbnail: { bytes: new Uint8Array([2]), width: 200, height: 256 } })),
  }
})
vi.mock('./file-decryption', () => ({
  decryptStoredFile: vi.fn(async () => ({ bytes: new TextEncoder().encode('decrypted text'), metadata: { mime: 'text/plain' } })),
}))

import { uploadEncryptedFile } from './file-upload'
import { decryptStoredFile } from './file-decryption'
import { extractPdf } from './media'
import {
  attachmentRejection,
  classifyFile,
  clearAttachmentContent,
  prepareAndUploadAttachment,
  resolveAttachmentText,
  resolveImageDataUrl,
  TEXT_INLINE_LIMIT_BYTES,
} from './attachments'

const CREDS = { userId: 'u1' }

beforeEach(() => {
  vi.clearAllMocks()
  clearAttachmentContent()
})

describe('classifyFile', () => {
  it('accepts images, PDFs, text, markdown, CSV, JSON and code', () => {
    expect(classifyFile({ name: 'a.png', type: 'image/png' })).toEqual({ kind: 'image', mime: 'image/png' })
    expect(classifyFile({ name: 'photo.JPG', type: '' })).toEqual({ kind: 'image', mime: 'image/jpeg' })
    expect(classifyFile({ name: 'doc.pdf', type: 'application/pdf' })).toEqual({ kind: 'pdf', mime: 'application/pdf' })
    expect(classifyFile({ name: 'notes.md', type: '' })).toEqual({ kind: 'text', mime: 'text/markdown' })
    expect(classifyFile({ name: 'data.csv', type: 'text/csv' })).toEqual({ kind: 'text', mime: 'text/csv' })
    expect(classifyFile({ name: 'x.json', type: 'application/json' })).toEqual({ kind: 'text', mime: 'application/json' })
    expect(classifyFile({ name: 'main.rs', type: 'application/octet-stream' })).toEqual({ kind: 'text', mime: 'text/x-rust' })
    expect(classifyFile({ name: 'Dockerfile', type: '' })).toEqual({ kind: 'text', mime: 'text/plain' })
  })

  it('refuses unsupported types, empty files and files over 25 MB', () => {
    expect(classifyFile({ name: 'a.heic', type: 'image/heic' })).toBeNull()
    expect(classifyFile({ name: 'a.zip', type: 'application/zip' })).toBeNull()
    expect(attachmentRejection({ name: 'a.zip', type: 'application/zip', size: 5 })).toMatch(/isn't supported/)
    expect(attachmentRejection({ name: 'big.png', type: 'image/png', size: 26 * 1024 * 1024 })).toMatch(/25 MB/)
    expect(attachmentRejection({ name: 'e.txt', type: 'text/plain', size: 0 })).toMatch(/empty/)
    expect(attachmentRejection({ name: 'ok.txt', type: 'text/plain', size: 5 })).toBeNull()
  })
})

describe('prepareAndUploadAttachment', () => {
  it('uploads an image with its thumbnail and keeps the model data URL', async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'cat.png', { type: 'image/png' })
    const ready = await prepareAndUploadAttachment(file, CREDS)
    expect(ready.attachment).toEqual({
      file_id: 'file-cat.png', name: 'cat.png', mime: 'image/png', size: 4, kind: 'image',
      width: 640, height: 480, thumbnail_id: 'thumb-cat.png',
    })
    expect(ready.dataUrl).toBe('data:image/png;base64,AAAA')
    const call = vi.mocked(uploadEncryptedFile).mock.calls[0][0]
    expect(call).toMatchObject({ purpose: 'attachment', metadata: { name: 'cat.png', mime: 'image/png', kind: 'image', width: 640, height: 480 } })
    expect(call.thumbnail).toEqual({ bytes: new Uint8Array([1]), width: 256, height: 192 })
    // The next turns reuse the data URL instead of decrypting the file again.
    expect(await resolveImageDataUrl('file-cat.png', 'image/png', CREDS)).toBe('data:image/png;base64,AAAA')
    expect(decryptStoredFile).not.toHaveBeenCalled()
  })

  it('caps inlined text at 100 KB', async () => {
    const big = 'x'.repeat(TEXT_INLINE_LIMIT_BYTES + 50)
    const ready = await prepareAndUploadAttachment(new File([big], 'big.txt', { type: 'text/plain' }), CREDS)
    expect(ready.truncated).toBe(true)
    expect(ready.text?.length).toBe(TEXT_INLINE_LIMIT_BYTES)
    expect(await resolveAttachmentText(ready.attachment, CREDS)).toEqual({ text: ready.text, truncated: true })
  })

  it('extracts PDF text in the browser and stores the first-page thumbnail', async () => {
    const ready = await prepareAndUploadAttachment(new File([new Uint8Array([37, 80, 68, 70])], 'paper.pdf', { type: 'application/pdf' }), CREDS)
    expect(extractPdf).toHaveBeenCalledWith(expect.any(Uint8Array), { maxTextBytes: 200 * 1024 })
    expect(ready.text).toBe('page one\n\npage two')
    expect(ready.attachment).toMatchObject({ kind: 'pdf', thumbnail_id: 'thumb-paper.pdf' })
  })

  it('says so when a PDF cannot be read', async () => {
    vi.mocked(extractPdf).mockRejectedValueOnce(new Error('bad xref'))
    await expect(prepareAndUploadAttachment(new File([new Uint8Array([1])], 'broken.pdf', { type: 'application/pdf' }), CREDS))
      .rejects.toThrow("broken.pdf: couldn't read this PDF.")
    expect(uploadEncryptedFile).not.toHaveBeenCalled()
  })

  it('decrypts an older attachment when its text is not cached', async () => {
    const text = await resolveAttachmentText({ file_id: 'old', name: 'old.txt', mime: 'text/plain', size: 3, kind: 'text' }, CREDS)
    expect(text).toEqual({ text: 'decrypted text', truncated: false })
    expect(decryptStoredFile).toHaveBeenCalledWith('old', CREDS)
  })
})
