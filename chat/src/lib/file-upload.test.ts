import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from './auth'
import { EncryptionService } from './encryption'
import { decryptFileBytes, decryptFileMetadata, unwrapFileKey } from './file-crypto'
import {
  _decryptionCacheStats,
  _setDecryptionCacheLimits,
  cleanupDecryptedFiles,
  DecryptionAbortedError,
  decryptStoredFile,
  getDecryptedFileUrl,
  primeDecryptedFile,
} from './file-decryption'
import { uploadEncryptedFile } from './file-upload'
import { resolveFileTransferUrl } from './api'

const CREDS = { userId: 'user-1' }

interface StoredFile {
  size: number
  purpose: string
  thumbnail_of?: string
  blob?: Uint8Array
  completion?: Record<string, unknown>
}

/** A fake backend for the /files endpoints (local-storage flavour: blobs PUT to /files/{id}/blob). */
function fakeFileServer(options: { presigned?: boolean; failBlobPut?: boolean } = {}) {
  const files = new Map<string, StoredFile>()
  const requests: Array<{ method: string; url: string; headers: Headers; init?: RequestInit }> = []
  let next = 0
  let gate: Promise<void> | null = null
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers as HeadersInit | undefined)
    requests.push({ method, url, headers, init })
    const u = new URL(url, 'http://localhost')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    if (u.hostname === 'bucket.s3.example') {
      const id = u.pathname.split('/').pop()!
      const file = files.get(id)!
      if (method === 'PUT') {
        file.blob = new Uint8Array(init!.body as Uint8Array)
        return new Response(null, { status: 200 })
      }
      if (gate) await gate
      return new Response(file.blob as BodyInit, { status: 200 })
    }
    if (method === 'POST' && u.pathname === '/api/chat/files') {
      const body = JSON.parse(String(init!.body))
      const id = `file-${++next}`
      files.set(id, { size: body.size, purpose: body.purpose, thumbnail_of: body.thumbnail_of })
      const uploadUrl = options.presigned ? `https://bucket.s3.example/put/${id}` : `/api/chat/files/${id}/blob`
      return json({ file_id: id, upload: { method: 'PUT', url: uploadUrl, headers: { 'Content-Type': 'application/octet-stream' } } })
    }
    const blobMatch = /^\/api\/chat\/files\/([^/]+)\/blob$/.exec(u.pathname)
    if (blobMatch) {
      const file = files.get(blobMatch[1])
      if (!file) return json({ detail: 'Not found' }, 404)
      if (method === 'PUT') {
        if (options.failBlobPut) return json({ detail: 'disk full' }, 500)
        file.blob = new Uint8Array(init!.body as Uint8Array)
        return new Response(null, { status: 204 })
      }
      if (gate) await gate
      return new Response(file.blob as BodyInit, { status: 200 })
    }
    const completeMatch = /^\/api\/chat\/files\/([^/]+)\/complete$/.exec(u.pathname)
    if (completeMatch && method === 'POST') {
      const file = files.get(completeMatch[1])!
      const body = JSON.parse(String(init!.body))
      if (!file.blob || file.blob.byteLength !== file.size) return json({ detail: 'size mismatch' }, 409)
      file.completion = body
      return json({ file_id: completeMatch[1], purpose: file.purpose })
    }
    const fileMatch = /^\/api\/chat\/files\/([^/]+)$/.exec(u.pathname)
    if (fileMatch) {
      const file = files.get(fileMatch[1])
      if (method === 'DELETE') {
        files.delete(fileMatch[1])
        return json({ ok: true })
      }
      if (!file?.completion) return json({ detail: 'Not found' }, 404)
      return json({
        file_id: fileMatch[1], purpose: file.purpose, size: file.size, ...file.completion,
        download: { url: options.presigned ? `https://bucket.s3.example/get/${fileMatch[1]}` : `/api/chat/files/${fileMatch[1]}/blob` },
      })
    }
    return json({ detail: `unexpected ${method} ${u.pathname}` }, 500)
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    files,
    requests,
    fetchMock,
    hold() {
      let release!: () => void
      gate = new Promise((resolve) => { release = resolve })
      return () => { gate = null; release() }
    },
  }
}

beforeEach(async () => {
  // A signed-in session: its CSRF token from the session read.
  auth.updateUser({ id: 'user-1' } as never)
  auth.setCsrfToken('csrf-abc')
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  EncryptionService.cacheDek('user-1', dek)
  cleanupDecryptedFiles()
})

afterEach(() => {
  vi.unstubAllGlobals()
  EncryptionService.clearCachedDek()
  _setDecryptionCacheLimits(80, 150 * 1024 * 1024)
})

const plaintext = new TextEncoder().encode('# Notes\nsecret plan')
const thumb = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]), width: 4, height: 3 }

describe('uploadEncryptedFile', () => {
  it('creates, uploads ciphertext and completes with the wrapped key and encrypted metadata', async () => {
    const server = fakeFileServer()
    const result = await uploadEncryptedFile({
      bytes: plaintext,
      metadata: { name: 'notes.md', mime: 'text/markdown', kind: 'text' },
      purpose: 'attachment',
      thumbnail: thumb,
      creds: CREDS,
    })

    const main = server.files.get(result.file_id)!
    expect(main.purpose).toBe('attachment')
    expect(main.size).toBe(plaintext.byteLength + 28)
    expect(new TextDecoder().decode(main.blob)).not.toContain('secret plan')
    expect(main.completion).toMatchObject({ enc_version: 3 })
    expect(Object.keys(main.completion!).sort()).toEqual(['enc_version', 'metadata_encrypted', 'metadata_iv', 'wrapped_key', 'wrapped_key_iv'])
    // Nothing on the wire names the file or its type.
    for (const request of server.requests) {
      expect(String(request.init?.body ?? '')).not.toContain('notes.md')
      expect(String(request.init?.body ?? '')).not.toContain('text/markdown')
    }

    // The thumbnail is its own encrypted file, linked by thumbnail_of, and named in the metadata.
    expect(result.thumbnail_id).toBeTruthy()
    const thumbFile = server.files.get(result.thumbnail_id!)!
    expect(thumbFile).toMatchObject({ purpose: 'thumbnail', thumbnail_of: result.file_id })
    const meta = await decryptFileMetadata(main.completion as never, result.file_id, 'user-1')
    // Bound to its file id: the thumbnail's id doesn't open it.
    await expect(decryptFileMetadata(main.completion as never, result.thumbnail_id!, 'user-1')).rejects.toThrow()
    expect(meta).toMatchObject({ name: 'notes.md', mime: 'text/markdown', kind: 'text', size: plaintext.byteLength, thumbnail_id: result.thumbnail_id })
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/)

    // The wrapped key really decrypts the stored blob.
    const key = await unwrapFileKey(main.completion as never, result.file_id, 'user-1')
    expect(new TextDecoder().decode(await decryptFileBytes(main.blob!, key))).toBe('# Notes\nsecret plan')
  })

  it('sends the local blob route through the session (cookie and CSRF token)', async () => {
    const server = fakeFileServer()
    await uploadEncryptedFile({ bytes: plaintext, metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS })
    const put = server.requests.find((r) => r.method === 'PUT')!
    expect(put.url).toMatch(/\/api\/chat\/files\/file-1\/blob$/)
    expect(put.headers.get('X-CSRF-Token')).toBe('csrf-abc')
    expect(put.init?.credentials).toBe('same-origin')
    expect(put.headers.get('Content-Type')).toBe('application/octet-stream')
  })

  it('PUTs to a presigned storage URL without credentials', async () => {
    const server = fakeFileServer({ presigned: true })
    const result = await uploadEncryptedFile({ bytes: plaintext, metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS })
    const put = server.requests.find((r) => r.method === 'PUT')!
    expect(put.url).toBe(`https://bucket.s3.example/put/${result.file_id}`)
    expect(put.headers.get('Authorization')).toBeNull()
    expect(put.headers.get('X-CSRF-Token')).toBeNull()
    expect(put.init?.credentials).toBe('omit')
    cleanupDecryptedFiles()
    const { bytes } = await decryptStoredFile(result.file_id, CREDS)
    expect(new TextDecoder().decode(bytes)).toBe('# Notes\nsecret plan')
    const get = server.requests.filter((r) => r.url.startsWith('https://bucket.s3.example/get/'))
    expect(get).toHaveLength(1)
    expect(get[0].headers.get('Authorization')).toBeNull()
    expect(get[0].init?.credentials).toBe('omit')
  })

  it('deletes the reserved file when the upload fails', async () => {
    const server = fakeFileServer({ failBlobPut: true })
    await expect(uploadEncryptedFile({ bytes: plaintext, metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS }))
      .rejects.toThrow(/disk full/)
    await vi.waitFor(() => expect(server.requests.some((r) => r.method === 'DELETE' && r.url.endsWith('/files/file-1'))).toBe(true))
  })

  it('refuses files over 25 MB before anything is sent', async () => {
    const server = fakeFileServer()
    await expect(uploadEncryptedFile({
      bytes: new Uint8Array(25 * 1024 * 1024 + 1), metadata: { name: 'big.bin', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS,
    })).rejects.toThrow(/25 MB/)
    expect(server.requests).toHaveLength(0)
  })
})

describe('file decryption cache', () => {
  it('decrypts a stored file once and serves the blob URL from the cache', async () => {
    const server = fakeFileServer()
    const { file_id } = await uploadEncryptedFile({ bytes: plaintext, metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS })
    cleanupDecryptedFiles()
    const before = server.requests.length
    const [first, second] = await Promise.all([getDecryptedFileUrl(file_id, CREDS), getDecryptedFileUrl(file_id, CREDS)])
    expect(first.url).toMatch(/^blob:/)
    expect(second.url).toBe(first.url)
    expect(first.metadata.name).toBe('a.txt')
    const afterFirst = server.requests.length
    expect(afterFirst - before).toBe(2) // GET /files/{id} + the blob download, once
    await getDecryptedFileUrl(file_id, CREDS)
    expect(server.requests.length).toBe(afterFirst)
  })

  it('evicts least-recently-used entries past the entry and byte budgets', () => {
    _setDecryptionCacheLimits(3, 1000)
    const meta = { name: 'x', mime: 'image/png', size: 1, kind: 'image' as const }
    for (let i = 0; i < 5; i += 1) primeDecryptedFile(`f${i}`, new Uint8Array(100), meta)
    expect(_decryptionCacheStats()).toEqual({ entries: 3, bytes: 300 })
    primeDecryptedFile('big', new Uint8Array(900), meta)
    expect(_decryptionCacheStats().bytes).toBeLessThanOrEqual(1000)
    // A single entry over budget is still kept (its URL was just handed out).
    primeDecryptedFile('huge', new Uint8Array(5000), meta)
    expect(_decryptionCacheStats()).toEqual({ entries: 1, bytes: 5000 })
  })

  it('never repopulates the cache after a sign-out cleanup mid-decrypt', async () => {
    const server = fakeFileServer()
    const { file_id } = await uploadEncryptedFile({ bytes: plaintext, metadata: { name: 'a.txt', mime: 'text/plain', kind: 'text' }, purpose: 'attachment', creds: CREDS })
    cleanupDecryptedFiles()
    const release = server.hold()
    const pending = getDecryptedFileUrl(file_id, CREDS)
    await vi.waitFor(() => expect(server.requests.some((r) => r.method === 'GET' && r.url.endsWith('/blob'))).toBe(true))
    cleanupDecryptedFiles()
    release()
    await expect(pending).rejects.toBeInstanceOf(DecryptionAbortedError)
    expect(_decryptionCacheStats().entries).toBe(0)
  })

  it('reports a deleted file as FileNotFoundError', async () => {
    fakeFileServer()
    await expect(decryptStoredFile('missing', CREDS)).rejects.toMatchObject({ name: 'FileNotFoundError', status: 404 })
  })
})

describe('resolveFileTransferUrl', () => {
  it('routes backend blob URLs through the same-origin API and leaves presigned URLs alone', () => {
    expect(resolveFileTransferUrl('/api/chat/files/abc/blob')).toEqual({ viaApi: true, url: '/api/chat/files/abc/blob' })
    expect(resolveFileTransferUrl('http://localhost:8300/api/chat/files/abc/blob')).toEqual({ viaApi: true, url: '/api/chat/files/abc/blob' })
    expect(resolveFileTransferUrl('https://bucket.s3.amazonaws.com/u/abc?X-Amz-Signature=1')).toEqual({
      viaApi: false, url: 'https://bucket.s3.amazonaws.com/u/abc?X-Amz-Signature=1',
    })
    // The server's explicit flag wins: auth:false never gets the session.
    expect(resolveFileTransferUrl('https://files.example.com/api/chat/files/abc/blob?sig=1', false).viaApi).toBe(false)
    expect(resolveFileTransferUrl('/api/chat/files/abc/blob', true)).toEqual({ viaApi: true, url: '/api/chat/files/abc/blob' })
  })
})
