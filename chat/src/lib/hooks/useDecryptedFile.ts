import React from 'react'
import { auth } from '@/lib/auth'
import { FileNotFoundError } from '@/lib/api'
import type { FileMetadata } from '@/lib/file-crypto'
import {
  downloadBlob,
  getDecryptedFileUrl,
  isLiveBlobUrl,
  peekDecryptedFileUrl,
  peekFileMetadata,
  releaseDecryptedFile,
  type DecryptedFileUrl,
} from '@/lib/file-decryption'

export type DecryptedFileStatus = 'idle' | 'loading' | 'ready' | 'deleted' | 'error'

export interface DecryptedFileState {
  url?: string
  metadata?: FileMetadata
  status: DecryptedFileStatus
  retry: () => void
}

/**
 * Where decrypted files come from. Unset (the app): the signed-in user's
 * files, keys unwrapped with their DEK (lib/file-decryption.ts). The share
 * viewer provides its own: files of a shared chat, keys from the snapshot.
 */
export interface FileSource {
  peek: (fileId: string) => DecryptedFileUrl | undefined
  get: (fileId: string) => Promise<DecryptedFileUrl>
}

export const FileSourceContext = React.createContext<FileSource | null>(null)

function currentCreds() {
  const user = auth.getUser()
  return user ? { userId: user.id } : null
}

function peekOwn(fileId: string): DecryptedFileUrl | undefined {
  const url = peekDecryptedFileUrl(fileId)
  if (!url) return undefined
  return { url, metadata: peekFileMetadata(fileId) as FileMetadata }
}

/** Decrypt a stored file into a blob URL (LRU-cached across the app). */
export function useDecryptedFileUrl(fileId: string | null | undefined, enabled = true): DecryptedFileState {
  const source = React.useContext(FileSourceContext)
  const [state, setState] = React.useState<{ id?: string; url?: string; metadata?: FileMetadata; status: DecryptedFileStatus }>(() => {
    const initial = fileId ? (source ? source.peek(fileId) : peekOwn(fileId)) : undefined
    return initial && fileId
      ? { id: fileId, url: initial.url, metadata: initial.metadata, status: 'ready' }
      : { id: fileId ?? undefined, status: 'idle' }
  })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (!fileId || !enabled) return
    let pending: Promise<DecryptedFileUrl>
    if (source) {
      const known = source.peek(fileId)
      if (known) {
        setState({ id: fileId, url: known.url, metadata: known.metadata, status: 'ready' })
        return
      }
      pending = source.get(fileId)
    } else {
      const cached = peekDecryptedFileUrl(fileId)
      if (cached && isLiveBlobUrl(cached)) {
        setState({ id: fileId, url: cached, metadata: peekFileMetadata(fileId), status: 'ready' })
        return
      }
      const creds = currentCreds()
      if (!creds) return
      pending = getDecryptedFileUrl(fileId, creds)
    }
    let cancelled = false
    setState({ id: fileId, status: 'loading' })
    pending
      .then(({ url, metadata }) => {
        if (!cancelled) setState({ id: fileId, url, metadata, status: 'ready' })
      })
      .catch((err) => {
        if (cancelled) return
        if (!(err instanceof FileNotFoundError)) console.warn('File decrypt failed:', fileId, err)
        setState({ id: fileId, status: err instanceof FileNotFoundError ? 'deleted' : 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [fileId, enabled, attempt, source])

  const retry = React.useCallback(() => setAttempt((n) => n + 1), [])
  if (state.id !== fileId) return { status: fileId ? 'loading' : 'idle', retry }
  return { url: state.url, metadata: state.metadata, status: state.status, retry }
}

/**
 * Release a decrypted URL a view stopped showing (lib/file-decryption.ts
 * `releaseDecryptedFile`). A share viewer's files stay until the viewer
 * closes (its store revokes them all then).
 */
export function useFileRelease(): (fileId: string, url: string) => void {
  const source = React.useContext(FileSourceContext)
  return React.useCallback((fileId: string, url: string) => {
    if (!source) releaseDecryptedFile(fileId, url)
  }, [source])
}

/** Decrypt a stored file and save it under `fallbackName` (or its stored name). */
export async function downloadDecryptedFile(fileId: string, fallbackName: string): Promise<void> {
  const creds = currentCreds()
  if (!creds) throw new Error('Unlock with your PIN first.')
  const { url, metadata } = await getDecryptedFileUrl(fileId, creds)
  downloadBlob(url, metadata.name || fallbackName, metadata.mime, metadata.kind)
}

/** `downloadDecryptedFile` through the current file source (the share viewer's, or the user's). */
export function useFileDownloader(): (fileId: string, fallbackName: string) => Promise<void> {
  const source = React.useContext(FileSourceContext)
  return React.useCallback(async (fileId: string, fallbackName: string) => {
    if (!source) return downloadDecryptedFile(fileId, fallbackName)
    const { url, metadata } = await source.get(fileId)
    downloadBlob(url, metadata.name || fallbackName, metadata.mime, metadata.kind)
  }, [source])
}
