import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupDecryptedFiles,
  isLiveBlobUrl,
  peekDecryptedFileUrl,
  peekFileMetadata,
  primeDecryptedFile,
  releaseDecryptedFile,
} from './file-decryption'

afterEach(() => {
  cleanupDecryptedFiles()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const META = { name: 'thumb.jpg', mime: 'image/jpeg', size: 3, kind: 'image' as const }

describe('releaseDecryptedFile', () => {
  it('drops the cached URL and revokes it after the grace period, keeping the metadata', () => {
    vi.useFakeTimers()
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const url = primeDecryptedFile('thumb', new Uint8Array([1, 2, 3]), META)
    releaseDecryptedFile('thumb', url)
    expect(peekDecryptedFileUrl('thumb')).toBeUndefined()
    expect(isLiveBlobUrl(url)).toBe(false)
    expect(peekFileMetadata('thumb')).toEqual(META)
    // Another view may still show it: not revoked at once.
    expect(revoke).not.toHaveBeenCalledWith(url)
    vi.advanceTimersByTime(60_000)
    expect(revoke).toHaveBeenCalledWith(url)
  })

  it('leaves a newer URL of the same file alone', () => {
    const url = primeDecryptedFile('thumb', new Uint8Array([1, 2, 3]), META)
    releaseDecryptedFile('thumb', 'blob:an-older-one')
    expect(peekDecryptedFileUrl('thumb')).toBe(url)
    expect(isLiveBlobUrl(url)).toBe(true)
  })
})
