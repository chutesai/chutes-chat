import { afterEach, describe, expect, it } from 'vitest'
import { EncryptionLockedError, EncryptionService } from './encryption'
import { decryptFileBytes, encryptFileBytes, generateFileKey, wrapFileKey } from './file-crypto'
import {
  base64UrlToBytes,
  buildShareUrl,
  bytesToBase64Url,
  decryptSnapshot,
  encryptSnapshot,
  generateShareId,
  generateShareKey,
  importShareKey,
  isWellFormedShareKey,
  MissingShareKeyError,
  readShareKeyFromHash,
  rewrapFileKeyForShare,
  ShareKeyError,
  unwrapSharedFileKey,
} from './share-crypto'
import { base64ToBytes } from './utils/base64'

afterEach(() => EncryptionService.clearCachedDek())

async function cacheDek(userId: string) {
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  EncryptionService.cacheDek(userId, dek)
}

describe('share keys and links', () => {
  it('makes 256-bit keys written as 43 base64url characters', async () => {
    const a = await generateShareKey()
    const b = await generateShareKey()
    expect(a.encoded).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.encoded).not.toBe(b.encoded)
    expect(base64UrlToBytes(a.encoded).byteLength).toBe(32)
    expect(a.key.extractable).toBe(false)
    const again = await importShareKey(a.encoded)
    // Same key: what one encrypts the other decrypts.
    const sealed = await encryptSnapshot({ hello: 'world' }, a.key)
    expect(await decryptSnapshot(sealed, again.key)).toEqual({ hello: 'world' })
  })

  it('round-trips base64url, including bytes that need - and _', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x00, 0x01])
    const encoded = bytesToBase64Url(bytes)
    expect(encoded).not.toMatch(/[+/=]/)
    expect(Array.from(base64UrlToBytes(encoded))).toEqual(Array.from(bytes))
  })

  it('refuses malformed or wrong-length keys', async () => {
    await expect(importShareKey('not base64!')).rejects.toBeInstanceOf(MissingShareKeyError)
    await expect(importShareKey(bytesToBase64Url(new Uint8Array(16)))).rejects.toBeInstanceOf(MissingShareKeyError)
    await expect(importShareKey('')).rejects.toBeInstanceOf(MissingShareKeyError)
  })

  it('accepts exactly 43 canonical base64url characters', async () => {
    const { encoded } = await generateShareKey()
    expect(isWellFormedShareKey(encoded)).toBe(true)
    // 42 or 44 characters, padding, standard-base64 characters: refused.
    for (const bad of [encoded.slice(1), `${encoded}A`, `${encoded}=`, encoded.replace(/^./, '+'), encoded.replace(/^./, '/')]) {
      expect(isWellFormedShareKey(bad)).toBe(false)
      await expect(importShareKey(bad)).rejects.toBeInstanceOf(MissingShareKeyError)
    }
    // A non-canonical last character (unused low bits set) decodes to the
    // same 32 bytes; only the canonical form is a key, so a key has one link.
    const canonical = bytesToBase64Url(new Uint8Array(32))
    expect(canonical.endsWith('A')).toBe(true)
    const nonCanonical = `${canonical.slice(0, 42)}B`
    expect(Array.from(base64UrlToBytes(nonCanonical))).toEqual(Array.from(new Uint8Array(32)))
    expect(isWellFormedShareKey(nonCanonical)).toBe(false)
    await expect(importShareKey(nonCanonical)).rejects.toBeInstanceOf(MissingShareKeyError)
  })

  it('makes share ids of 22 base64url characters (16 random bytes)', () => {
    const a = generateShareId()
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(base64UrlToBytes(a).byteLength).toBe(16)
    expect(generateShareId()).not.toBe(a)
  })

  it('reads the key from the fragment only', () => {
    expect(readShareKeyFromHash('#k=abc_-1')).toBe('abc_-1')
    expect(readShareKeyFromHash('k=abc')).toBe('abc')
    expect(readShareKeyFromHash('#v=2&k=abc&x=1')).toBe('abc')
    expect(readShareKeyFromHash('#k=')).toBeNull()
    expect(readShareKeyFromHash('#kk=abc')).toBeNull()
    expect(readShareKeyFromHash('')).toBeNull()
  })

  it('builds /s/<id>#k=<key> links', () => {
    expect(buildShareUrl('https://chat.chutes.ai/', 'Ab_c-1', 'KEY')).toBe('https://chat.chutes.ai/s/Ab_c-1#k=KEY')
  })
})

describe('snapshot encryption', () => {
  it('round-trips and leaves no plaintext in the ciphertext', async () => {
    const { key } = await generateShareKey()
    const snapshot = { v: 1, title: 'PLAINTEXT-TITLE', nodes: [{ id: 'a', payload: { v: 1, text: 'PLAINTEXT-BODY' } }] }
    const sealed = await encryptSnapshot(snapshot, key)
    expect(sealed.enc_version).toBe(1)
    expect(base64ToBytes(sealed.snapshot_iv).byteLength).toBe(12)
    const raw = new TextDecoder().decode(base64ToBytes(sealed.snapshot_encrypted))
    expect(raw).not.toContain('PLAINTEXT')
    expect(sealed.snapshot_encrypted).not.toContain('PLAINTEXT')
    expect(await decryptSnapshot(sealed, key)).toEqual(snapshot)
    // The public route serves raw bytes: those decrypt the same way.
    expect(await decryptSnapshot({ snapshot_ciphertext: base64ToBytes(sealed.snapshot_encrypted), snapshot_iv: sealed.snapshot_iv, enc_version: 1 }, key)).toEqual(snapshot)
    // A fresh IV every time.
    expect((await encryptSnapshot(snapshot, key)).snapshot_iv).not.toBe(sealed.snapshot_iv)
  })

  it('fails with ShareKeyError on a wrong key, tampering or another format', async () => {
    const { key } = await generateShareKey()
    const other = await generateShareKey()
    const sealed = await encryptSnapshot({ v: 1 }, key)
    await expect(decryptSnapshot(sealed, other.key)).rejects.toBeInstanceOf(ShareKeyError)
    const bytes = base64ToBytes(sealed.snapshot_encrypted)
    bytes[0] ^= 0xff
    const tampered = { ...sealed, snapshot_encrypted: btoa(String.fromCharCode(...bytes)) }
    await expect(decryptSnapshot(tampered, key)).rejects.toBeInstanceOf(ShareKeyError)
    await expect(decryptSnapshot({ ...sealed, enc_version: 2 }, key)).rejects.toBeInstanceOf(ShareKeyError)
  })
})

describe('file key re-wrap', () => {
  it('re-wraps the stored file key under the share key; the blob is untouched', async () => {
    await cacheDek('owner')
    const fileKey = await generateFileKey()
    const blob = await encryptFileBytes(new TextEncoder().encode('shared file bytes'), fileKey)
    const stored = await wrapFileKey(fileKey, 'file-1', 'owner')
    const { key: shareKey } = await generateShareKey()

    const wrapped = await rewrapFileKeyForShare(stored, 'file-1', 'owner', shareKey)
    expect(wrapped.share_wrapped_key).not.toBe(stored.wrapped_key)

    // A viewer: no DEK at all, only the share key.
    EncryptionService.clearCachedDek()
    const unwrapped = await unwrapSharedFileKey(wrapped, 'file-1', shareKey)
    expect(unwrapped.extractable).toBe(false)
    expect(new TextDecoder().decode(await decryptFileBytes(blob, unwrapped))).toBe('shared file bytes')
  })

  it('binds the wrapped key to its file id and share key', async () => {
    await cacheDek('owner')
    const stored = await wrapFileKey(await generateFileKey(), 'file-1', 'owner')
    const { key: shareKey } = await generateShareKey()
    const other = await generateShareKey()
    const wrapped = await rewrapFileKeyForShare(stored, 'file-1', 'owner', shareKey)
    await expect(unwrapSharedFileKey(wrapped, 'file-2', shareKey)).rejects.toThrow()
    await expect(unwrapSharedFileKey(wrapped, 'file-1', other.key)).rejects.toThrow()
    // The owner's stored key is bound to its file too: it won't re-wrap as another file's.
    await expect(rewrapFileKeyForShare(stored, 'file-2', 'owner', shareKey)).rejects.toThrow()
  })

  it('needs the owner’s DEK', async () => {
    const { key: shareKey } = await generateShareKey()
    await expect(rewrapFileKeyForShare({ wrapped_key: 'AAAA', wrapped_key_iv: 'AAAA' }, 'f', 'owner', shareKey))
      .rejects.toBeInstanceOf(EncryptionLockedError)
  })
})
