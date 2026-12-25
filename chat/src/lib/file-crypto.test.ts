import { afterEach, describe, expect, it } from 'vitest'
import { EncryptionLockedError, EncryptionService } from './encryption'
import {
  decryptFileBytes,
  decryptFileMetadata,
  encryptFileBytes,
  encryptFileMetadata,
  generateFileKey,
  sha256Hex,
  unwrapFileKey,
  wrapFileKey,
} from './file-crypto'

async function cacheDek(userId: string) {
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  EncryptionService.cacheDek(userId, dek)
  return dek
}

afterEach(() => EncryptionService.clearCachedDek())

describe('file crypto', () => {
  it('round-trips bytes as IV(12) || AES-GCM ciphertext', async () => {
    const key = await generateFileKey()
    const bytes = new TextEncoder().encode('hello file')
    const blob = await encryptFileBytes(bytes, key)
    // 12-byte IV + plaintext + 16-byte GCM tag.
    expect(blob.byteLength).toBe(12 + bytes.byteLength + 16)
    expect(new TextDecoder().decode(blob)).not.toContain('hello file')
    expect(new TextDecoder().decode(await decryptFileBytes(blob, key))).toBe('hello file')
  })

  it('uses a fresh IV per encryption', async () => {
    const key = await generateFileKey()
    const bytes = new Uint8Array([1, 2, 3])
    const a = await encryptFileBytes(bytes, key)
    const b = await encryptFileBytes(bytes, key)
    expect(Array.from(a.subarray(0, 12))).not.toEqual(Array.from(b.subarray(0, 12)))
  })

  it('fails to decrypt with the wrong key or a tampered blob', async () => {
    const key = await generateFileKey()
    const other = await generateFileKey()
    const blob = await encryptFileBytes(new Uint8Array([9, 9, 9, 9]), key)
    await expect(decryptFileBytes(blob, other)).rejects.toThrow()
    const tampered = blob.slice()
    tampered[tampered.length - 1] ^= 0xff
    await expect(decryptFileBytes(tampered, key)).rejects.toThrow()
    await expect(decryptFileBytes(new Uint8Array(5), key)).rejects.toThrow(/too short/)
  })

  it('wraps the file key with the DEK and unwraps it to a decrypt-only key', async () => {
    await cacheDek('user-1')
    const key = await generateFileKey()
    const blob = await encryptFileBytes(new TextEncoder().encode('secret'), key)
    const wrapped = await wrapFileKey(key, 'file-1', 'user-1')
    expect(wrapped.wrapped_key).toBeTruthy()
    expect(wrapped.wrapped_key_iv).toBeTruthy()
    const unwrapped = await unwrapFileKey(wrapped, 'file-1', 'user-1')
    expect(unwrapped.extractable).toBe(false)
    expect(unwrapped.usages).toEqual(['decrypt'])
    expect(new TextDecoder().decode(await decryptFileBytes(blob, unwrapped))).toBe('secret')
  })

  it('refuses to unwrap under another DEK (wrong key) and without one (locked)', async () => {
    await cacheDek('user-1')
    const wrapped = await wrapFileKey(await generateFileKey(), 'file-1', 'user-1')
    await cacheDek('user-1') // a different DEK
    await expect(unwrapFileKey(wrapped, 'file-1', 'user-1')).rejects.toThrow()
    EncryptionService.clearCachedDek()
    await expect(unwrapFileKey(wrapped, 'file-1', 'user-1')).rejects.toBeInstanceOf(EncryptionLockedError)
    await expect(wrapFileKey(await generateFileKey(), 'file-1', 'user-1')).rejects.toBeInstanceOf(EncryptionLockedError)
  })

  it('binds the wrapped key to its file id: moved onto another file, it does not unwrap', async () => {
    await cacheDek('user-1')
    const wrapped = await wrapFileKey(await generateFileKey(), 'file-1', 'user-1')
    await expect(unwrapFileKey(wrapped, 'file-2', 'user-1')).rejects.toThrow()
    await expect(unwrapFileKey(wrapped, 'file-1', 'user-1')).resolves.toBeDefined()
  })

  it('encrypts metadata with the DEK and validates it on the way back', async () => {
    await cacheDek('user-1')
    const meta = { name: 'notes.md', mime: 'text/markdown', size: 12, kind: 'text' as const, thumbnail_id: 't1' }
    const encrypted = await encryptFileMetadata(meta, 'file-1', 'user-1')
    expect(encrypted.metadata_encrypted).not.toContain('notes.md')
    expect(await decryptFileMetadata(encrypted, 'file-1', 'user-1')).toEqual(meta)
  })

  it('binds metadata to its file id: another file\'s metadata does not decrypt', async () => {
    await cacheDek('user-1')
    const encrypted = await encryptFileMetadata({ name: 'a.png', mime: 'image/png', size: 1, kind: 'image' }, 'file-1', 'user-1')
    await expect(decryptFileMetadata(encrypted, 'file-2', 'user-1')).rejects.toThrow()
  })

  it('hashes plaintext with SHA-256', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('decrypted blob types', () => {
  it('keeps inert types and turns anything a browser could run into octet-stream', async () => {
    const { safeBlobType } = await import('./file-decryption')
    expect(safeBlobType('image/png')).toBe('image/png')
    expect(safeBlobType('IMAGE/JPEG; charset=x')).toBe('image/jpeg')
    expect(safeBlobType('application/pdf')).toBe('application/pdf')
    expect(safeBlobType('video/mp4')).toBe('video/mp4')
    for (const risky of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/javascript', '', undefined]) {
      expect(safeBlobType(risky)).toBe('application/octet-stream')
    }
  })
})
