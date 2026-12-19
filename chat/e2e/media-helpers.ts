import { deflateSync } from 'node:zlib'
import { expect, Locator, Page, test } from '@playwright/test'
import { API_URL, authHeaders, getAccessToken, getChatMain, getMessageList } from './helpers'

/**
 * Helpers for the specs of attachments, tools, image mode, titles, search and
 * the library. The specs that need the backend's file, image-model, title and
 * tool-stub routes skip against a backend without them.
 */

/** Skip the test unless the backend serves the file, image-model and title routes (probed with GET /models/images). */
export async function requireMediaRoutes(page: Page): Promise<string> {
  const token = await getAccessToken(page)
  const res = await page.request.get(`${API_URL}/models/images`, { headers: authHeaders(token) })
  test.skip(res.status() === 404 || res.status() === 405, 'Needs the backend routes for files, image models and titles (GET /models/images is missing)')
  return token
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buf) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** A valid solid-colour PNG. */
export function solidPng(width = 16, height = 12, rgb: [number, number, number] = [200, 60, 40]): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).map((_, i) => rgb[i % 3])])
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** A one-page PDF whose page says `text` (Helvetica, so pdf.js extracts it). */
export function minimalPdf(text: string): Buffer {
  const content = `BT /F1 18 Tf 20 80 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((obj, i) => {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

export interface E2EFile {
  name: string
  mimeType: string
  buffer: Buffer
}

/** Attach files through the composer's file picker and wait until each is encrypted and uploaded. */
export async function attachFiles(page: Page, files: E2EFile[]): Promise<void> {
  const before = await page.getByTestId('composer-attachment').count()
  await page.getByTestId('composer-file-input').setInputFiles(files)
  const chips = page.getByTestId('composer-attachment')
  await expect(chips).toHaveCount(before + files.length, { timeout: 15_000 })
  for (let i = 0; i < before + files.length; i++) {
    await expect(chips.nth(i)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
  }
}

/** The newest message row of a sender in the list view. */
export function lastMessage(page: Page, sender: 'user' | 'assistant'): Locator {
  return getMessageList(page).locator(`[data-message-id][data-sender="${sender}"]`).last()
}

/** Every encrypted image inside `scope` finished decrypting. */
export async function expectImagesDecrypted(scope: Locator, testId: string, count: number) {
  const images = scope.getByTestId(testId)
  await expect(images).toHaveCount(count, { timeout: 20_000 })
  for (let i = 0; i < count; i++) {
    await expect(images.nth(i)).toHaveAttribute('data-state', 'ready', { timeout: 20_000 })
    await expect(images.nth(i).locator('img')).toHaveAttribute('src', /^blob:/)
  }
}

/** The list row of `messageId` while it's highlighted (search result, library link). */
export function highlightedRow(page: Page, messageId: string): Locator {
  return getMessageList(page).locator('[data-highlighted="true"]').filter({ has: page.locator(`[data-message-id="${messageId}"]`) })
}

/** Requests that store something, for no-plaintext checks. */
export function captureStores(page: Page): Array<{ url: string; body: string }> {
  const seen: Array<{ url: string; body: string }> = []
  page.on('request', (request) => {
    const url = request.url()
    if (request.method() === 'GET') return
    if (/\/api\/chat\/(messages\/store|files)/.test(url)) seen.push({ url, body: request.postData() ?? '' })
  })
  return seen
}

export { getChatMain }
