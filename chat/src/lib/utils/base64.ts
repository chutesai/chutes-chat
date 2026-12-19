/** Base64 <-> bytes helpers (chunked, so multi-MB files don't blow the call stack). */

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** `data:<mime>;base64,<...>` for these bytes. */
export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`
}

/** The bytes and MIME type of a base64 `data:` URL; null for anything else. */
export function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mime: string } | null {
  const match = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]*)$/.exec(dataUrl)
  if (!match) return null
  try {
    return { mime: match[1] || 'application/octet-stream', bytes: base64ToBytes(match[2]) }
  } catch {
    return null
  }
}
