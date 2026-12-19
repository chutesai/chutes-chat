/**
 * Browser media helpers for attachments: image dimensions and JPEG
 * thumbnails (canvas), downscaling images for the model, and PDF text +
 * first-page thumbnails with pdf.js (loaded on first use; its worker is
 * bundled from this origin).
 *
 * Everything here runs on plaintext in memory only. In environments
 * without a canvas (tests, very old browsers) the image helpers return
 * null and callers carry on without thumbnails.
 */

import { bytesToDataUrl, base64ToBytes } from './utils/base64'

/** Long side of new thumbnails: sharp in a small grid cell at 2× without the full image. */
export const THUMBNAIL_MAX_SIDE = 512
/**
 * A thumbnail on screen is replaced with the full image once its box needs
 * more than this many device pixels per thumbnail pixel (components/files/encrypted-image.tsx).
 */
export const FULL_IMAGE_UPSCALE_LIMIT = 1.25

/**
 * How far an image is enlarged to cover a box (CSS size × device pixel ratio):
 * `object-cover` fills both sides, so the larger of the two ratios. 0 when a
 * size is unknown (not laid out or not loaded yet).
 */
export function coverUpscale(
  box: { width: number; height: number },
  image: { width: number; height: number },
  devicePixelRatio: number,
): number {
  if (!(box.width > 0 && box.height > 0 && image.width > 0 && image.height > 0)) return 0
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1
  return Math.max((box.width * dpr) / image.width, (box.height * dpr) / image.height)
}
/** Images sent to the model are downscaled past either bound. */
export const MODEL_IMAGE_MAX_SIDE = 2048
export const MODEL_IMAGE_MAX_BYTES = 3.5 * 1024 * 1024

interface DecodedImage {
  width: number
  height: number
  source: CanvasImageSource
  close: () => void
}

async function decodeImage(blob: Blob): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() }
    } catch {
      // fall through to <img>
    }
  }
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    await img.decode()
    if (!img.naturalWidth) return null
    return { width: img.naturalWidth, height: img.naturalHeight, source: img, close: () => {} }
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') return resolve(null)
    canvas.toBlob(async (blob) => {
      if (!blob) return resolve(null)
      resolve(new Uint8Array(await blob.arrayBuffer()))
    }, 'image/jpeg', quality)
  })
}

function drawScaled(source: CanvasImageSource, width: number, height: number, maxSide: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const scale = Math.min(1, maxSide / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    ctx = null
  }
  if (!ctx) return null
  // JPEG has no alpha: paint transparent areas white.
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

export interface ImageInfo {
  width: number
  height: number
  /** A JPEG thumbnail (long side ≤ THUMBNAIL_MAX_SIDE), when a canvas is available. */
  thumbnail: { bytes: Uint8Array; width: number; height: number } | null
}

/** Dimensions and a JPEG thumbnail of an image; null when it can't be decoded. */
export async function inspectImage(blob: Blob): Promise<ImageInfo | null> {
  const image = await decodeImage(blob)
  if (!image) return null
  try {
    const canvas = drawScaled(image.source, image.width, image.height, THUMBNAIL_MAX_SIDE)
    const bytes = canvas ? await canvasToJpeg(canvas, 0.82) : null
    return {
      width: image.width,
      height: image.height,
      thumbnail: bytes && canvas ? { bytes, width: canvas.width, height: canvas.height } : null,
    }
  } finally {
    image.close()
  }
}

/**
 * A data URL of the image for an OpenAI `image_url` part: the original when
 * it's small enough, else a JPEG scaled to ≤ 2048 px (the stored attachment
 * keeps the original). Falls back to the original without a canvas.
 */
export async function imageDataUrlForModel(bytes: Uint8Array, mime: string): Promise<string> {
  if (bytes.byteLength <= MODEL_IMAGE_MAX_BYTES && mime !== 'image/gif') {
    const image = await decodeImage(new Blob([bytes as BlobPart], { type: mime }))
    if (!image) return bytesToDataUrl(bytes, mime)
    const fits = Math.max(image.width, image.height) <= MODEL_IMAGE_MAX_SIDE
    image.close()
    if (fits) return bytesToDataUrl(bytes, mime)
  }
  const image = await decodeImage(new Blob([bytes as BlobPart], { type: mime }))
  if (!image) return bytesToDataUrl(bytes, mime)
  try {
    const canvas = drawScaled(image.source, image.width, image.height, MODEL_IMAGE_MAX_SIDE)
    const jpeg = canvas ? await canvasToJpeg(canvas, 0.9) : null
    return jpeg ? bytesToDataUrl(jpeg, 'image/jpeg') : bytesToDataUrl(bytes, mime)
  } finally {
    image.close()
  }
}

/** Image dimensions of base64 image bytes (generated images); null when unknown. */
export async function base64ImageInfo(b64: string, mime: string): Promise<{ bytes: Uint8Array; info: ImageInfo | null }> {
  const bytes = base64ToBytes(b64)
  return { bytes, info: await inspectImage(new Blob([bytes as BlobPart], { type: mime })) }
}

// ---------------------------------------------------------------------------
// PDF (pdf.js)
// ---------------------------------------------------------------------------

type PdfJs = typeof import('pdfjs-dist')
let pdfjsPromise: Promise<PdfJs> | null = null

function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import('pdfjs-dist')
      if (!pdfjs.GlobalWorkerOptions.workerPort && typeof Worker !== 'undefined') {
        pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL('./pdf-worker.ts', import.meta.url), { type: 'module' })
      }
      return pdfjs
    })()
    pdfjsPromise.catch(() => { pdfjsPromise = null })
  }
  return pdfjsPromise
}

export interface PdfExtract {
  text: string
  truncated: boolean
  pageCount: number
  thumbnail: { bytes: Uint8Array; width: number; height: number } | null
}

/** Cut a string to at most `maxBytes` of UTF-8 (never mid-character). */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength <= maxBytes) return { text, truncated: false }
  // TextDecoder drops a trailing partial sequence with fatal: false → U+FFFD; trim it.
  const cut = new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/�+$/, '')
  return { text: cut, truncated: true }
}

/**
 * Extract a PDF's text (capped at `maxTextBytes` of UTF-8) and render its
 * first page as a JPEG thumbnail.
 */
export async function extractPdf(bytes: Uint8Array, options: { maxTextBytes: number; thumbnail?: boolean }): Promise<PdfExtract> {
  const pdfjs = await loadPdfJs()
  // getDocument transfers the buffer to the worker: hand it a copy.
  // pdf.js 6 compiles fonts without eval, so it runs under the CSP
  // (no 'unsafe-eval').
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true })
  const doc = await task.promise
  try {
    let text = ''
    let truncated = false
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber)
      const content = await page.getTextContent()
      const pageText = content.items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
        .join('')
        .trim()
      page.cleanup()
      if (pageText) text += (text ? '\n\n' : '') + pageText
      if (new TextEncoder().encode(text).byteLength > options.maxTextBytes) {
        truncated = true
        break
      }
    }
    const capped = truncateUtf8(text, options.maxTextBytes)
    let thumbnail: PdfExtract['thumbnail'] = null
    if (options.thumbnail !== false && typeof document !== 'undefined') {
      try {
        const page = await doc.getPage(1)
        const base = page.getViewport({ scale: 1 })
        const scale = Math.min(2, THUMBNAIL_MAX_SIDE / Math.max(base.width, base.height))
        const viewport = page.getViewport({ scale })
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          await page.render({ canvas, canvasContext: ctx, viewport }).promise
          const jpeg = await canvasToJpeg(canvas, 0.82)
          if (jpeg) thumbnail = { bytes: jpeg, width: canvas.width, height: canvas.height }
        }
        page.cleanup()
      } catch (err) {
        console.warn('PDF thumbnail failed:', err)
      }
    }
    return { text: capped.text, truncated: truncated || capped.truncated, pageCount: doc.numPages, thumbnail }
  } finally {
    void task.destroy()
  }
}
