import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, listFiles: vi.fn(), deleteFile: vi.fn(async () => {}) }
})
vi.mock('@/lib/file-decryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-decryption')>()
  return { ...actual, getFileMetadata: vi.fn(), forgetFile: vi.fn() }
})
vi.mock('@/lib/hooks/useDecryptedFile', () => ({
  useDecryptedFileUrl: (fileId?: string) => (fileId ? { status: 'ready', url: `blob:${fileId}`, metadata: { name: fileId, mime: 'image/png' }, retry: vi.fn() } : { status: 'idle', retry: vi.fn() }),
  downloadDecryptedFile: vi.fn(async () => {}),
  useFileRelease: () => () => {},
}))

import * as api from '@/lib/api'
import { forgetFile, getFileMetadata } from '@/lib/file-decryption'
import { downloadDecryptedFile } from '@/lib/hooks/useDecryptedFile'
import { DialogProvider } from '../dialogs'
import { LibraryPage } from './library-page'

const META: Record<string, Awaited<ReturnType<typeof getFileMetadata>>> = {
  photo: { name: 'photo.jpg', mime: 'image/jpeg', size: 2048, kind: 'image', thumbnail_id: 'photo-t' },
  gen: { name: 'image.png', mime: 'image/png', size: 4096, kind: 'image', prompt: 'a red fox', model: 'img' },
  doc: { name: 'report.pdf', mime: 'application/pdf', size: 10_000, kind: 'pdf', thumbnail_id: 'doc-t' },
}

beforeEach(() => {
  localStorage.setItem('chutes_chat_user', JSON.stringify({ id: 'user-1' }))
  vi.mocked(api.listFiles).mockResolvedValue({
    files: [
      { file_id: 'gen', purpose: 'generated', chat_id: 'c1', message_id: 'm2', created_at: '2026-12-02T00:00:00Z' },
      { file_id: 'photo', purpose: 'attachment', chat_id: 'c1', message_id: 'm1', created_at: '2026-12-01T00:00:00Z' },
      { file_id: 'photo-t', purpose: 'thumbnail', thumbnail_of: 'photo' },
      { file_id: 'doc', purpose: 'attachment', created_at: '2026-11-01T00:00:00Z' },
    ],
    next_cursor: null,
  })
  vi.mocked(getFileMetadata).mockImplementation(async (id) => META[id])
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderPage() {
  return render(<DialogProvider><LibraryPage /></DialogProvider>)
}

describe('LibraryPage', () => {
  it('lists files (not thumbnails) with decrypted names and thumbnails', async () => {
    renderPage()
    await waitFor(() => expect(screen.getAllByTestId('library-item')).toHaveLength(3))
    await screen.findByText('photo.jpg')
    expect(screen.getByText('report.pdf')).toBeInTheDocument()
    const photo = screen.getAllByTestId('library-item').find((el) => el.dataset.fileId === 'photo')!
    expect(photo.querySelector('img')).toHaveAttribute('src', 'blob:photo-t')
    const doc = screen.getAllByTestId('library-item').find((el) => el.dataset.fileId === 'doc')!
    expect(doc.querySelector('img')).toHaveAttribute('src', 'blob:doc-t')
    expect(within(doc).getByText('Not in a chat')).toBeInTheDocument()
  })

  it('filters by kind', async () => {
    renderPage()
    await screen.findByText('report.pdf')
    fireEvent.click(screen.getByRole('tab', { name: 'Generated' }))
    expect(screen.getAllByTestId('library-item').map((el) => el.dataset.fileId)).toEqual(['gen'])
    fireEvent.click(screen.getByRole('tab', { name: 'Images' }))
    expect(screen.getAllByTestId('library-item').map((el) => el.dataset.fileId)).toEqual(['photo'])
    fireEvent.click(screen.getByRole('tab', { name: 'Documents' }))
    expect(screen.getAllByTestId('library-item').map((el) => el.dataset.fileId)).toEqual(['doc'])
  })

  it('links to the source message, downloads decrypted, and deletes after confirming', async () => {
    renderPage()
    await screen.findByText('photo.jpg')
    const photo = screen.getAllByTestId('library-item').find((el) => el.dataset.fileId === 'photo')!
    expect(within(photo).getByRole('link', { name: /Open chat/ })).toHaveAttribute('href', '/?c=c1&m=m1')

    fireEvent.click(within(photo).getByRole('button', { name: 'Download photo.jpg' }))
    await waitFor(() => expect(downloadDecryptedFile).toHaveBeenCalledWith('photo', 'photo.jpg'))

    fireEvent.click(within(photo).getByRole('button', { name: 'Delete photo.jpg' }))
    const dialog = await screen.findByTestId('app-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteFile).toHaveBeenCalledWith('photo'))
    expect(forgetFile).toHaveBeenCalledWith('photo')
    await waitFor(() => expect(screen.getAllByTestId('library-item').map((el) => el.dataset.fileId)).toEqual(['gen', 'doc']))
  })

  it('opens images in the lightbox', async () => {
    renderPage()
    await screen.findByText('photo.jpg')
    fireEvent.click(screen.getByRole('button', { name: 'Open a red fox' }))
    expect(within(screen.getByTestId('image-lightbox')).getByRole('img')).toHaveAttribute('src', 'blob:gen')
  })
})
