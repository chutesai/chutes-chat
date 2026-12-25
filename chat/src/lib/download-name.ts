/**
 * Filenames for downloads of decrypted files.
 *
 * The name comes from encrypted metadata someone else may have written (a
 * shared chat, a copy of one), so it's treated as hostile:
 * - bidi and invisible formatting characters are removed, so
 *   `invoice<U+202E>fdp.exe` can't display as `invoiceexe.pdf`;
 * - control characters, path separators and characters Windows reserves are
 *   replaced; leading/trailing dots and spaces are trimmed; Windows device
 *   names (CON, NUL, COM1…) are defused; the length is capped;
 * - the extension is forced from the file's kind and MIME type: an image
 *   ends in an image extension, a generated video in .mp4 or .webm, a PDF
 *   in .pdf, text in a plain-text extension. A name whose extension doesn't
 *   fit gets the right one appended (`photo.exe` → `photo.exe.png`), so
 *   nothing executable or renderable-as-a-page (.exe, .html, .svg, .js…) is
 *   ever saved.
 */

import type { AttachmentKind } from './message-payload'

const MAX_NAME_LENGTH = 120

// Bidi embeddings/overrides/isolates and marks, plus zero-width and other
// invisible format characters that can hide or reorder an extension.
const INVISIBLE = /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]/g
// C0 and C1 controls, DEL.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g
// Path separators and characters reserved on Windows.
const RESERVED = /[\\/:*?"<>|]/g
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])(\..*)?$/i

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}
const IMAGE_EXTENSION_SET = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'])

const VIDEO_EXTENSIONS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
}
const VIDEO_EXTENSION_SET = new Set(['mp4', 'webm'])

const TEXT_EXTENSIONS: Record<string, string> = {
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
}
// Plain-text extensions a name may keep: none of them runs or renders as a
// page when opened (so no .js/.py/.sh/.bat/.ps1/.html/.svg/.xml).
const TEXT_EXTENSION_SET = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'toml'])

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** The kind a download is saved as: the stored kind, else what the MIME type says. */
function effectiveKind(kind: AttachmentKind | undefined, mime: string): AttachmentKind | 'binary' {
  if (kind) return kind
  if (mime.startsWith('image/')) return 'image'
  if (mime in VIDEO_EXTENSIONS) return 'video'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('text/') || mime === 'application/json') return 'text'
  return 'binary'
}

/** Strip and replace what a filename must not carry (no extension logic). */
export function cleanFilename(raw: string): string {
  let name = String(raw ?? '')
    .normalize('NFC')
    .replace(INVISIBLE, '')
    .replace(/[\t\n\r\v\f]/g, ' ')
    .replace(CONTROL, '')
    .replace(RESERVED, '_')
    .replace(/\s+/g, ' ')
  // Leading dots hide the file (or walk up a path); trailing dots and
  // spaces are dropped by Windows, which can expose a different extension.
  name = name.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '')
  if (WINDOWS_DEVICE.test(name)) name = `_${name}`
  return name
}

/** Cap at MAX_NAME_LENGTH code points, keeping the end (the extension) intact. */
function capLength(base: string, extension: string): string {
  const budget = MAX_NAME_LENGTH - (extension ? extension.length + 1 : 0)
  const chars = [...base]
  const trimmed = chars.length > budget ? chars.slice(0, budget).join('').replace(/[\s.]+$/, '') : base
  return extension ? `${trimmed}.${extension}` : trimmed
}

/**
 * A safe filename for saving decrypted bytes: cleaned, length-capped, and
 * ending in an extension that matches the file's kind and (inert) MIME type.
 */
export function safeDownloadName(
  name: string | null | undefined,
  options: { kind?: AttachmentKind; mime?: string | null } = {},
): string {
  const mime = (options.mime ?? '').split(';')[0].trim().toLowerCase()
  const kind = effectiveKind(options.kind, mime)
  const cleaned = cleanFilename(name ?? '') || 'file'
  const current = extensionOf(cleaned)

  let required: string
  let keep: boolean
  switch (kind) {
    case 'image':
      required = IMAGE_EXTENSIONS[mime] ?? 'png'
      keep = IMAGE_EXTENSION_SET.has(current)
      break
    case 'video':
      required = VIDEO_EXTENSIONS[mime] ?? 'mp4'
      keep = VIDEO_EXTENSION_SET.has(current) && required === current
      break
    case 'pdf':
      required = 'pdf'
      keep = current === 'pdf'
      break
    case 'text':
      required = TEXT_EXTENSIONS[mime] ?? 'txt'
      keep = TEXT_EXTENSION_SET.has(current)
      break
    default:
      required = 'bin'
      keep = current === 'bin'
  }
  if (keep) {
    const base = cleaned.slice(0, cleaned.length - current.length - 1)
    return capLength(base || 'file', cleaned.slice(cleaned.length - current.length))
  }
  return capLength(cleaned, required)
}
