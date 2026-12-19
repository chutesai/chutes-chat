import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/hooks/useDecryptedFile', async () => {
  const downloadDecryptedFile = vi.fn(async () => {})
  return {
    useDecryptedFileUrl: (fileId?: string) => (fileId === 'gone'
      ? { status: 'deleted', retry: vi.fn() }
      : fileId ? { status: 'ready', url: `blob:${fileId}`, metadata: { name: `${fileId}.png`, mime: 'image/png' }, retry: vi.fn() } : { status: 'idle', retry: vi.fn() }),
    downloadDecryptedFile,
    // The app's file source: the user's own files.
    useFileDownloader: () => downloadDecryptedFile,
    useFileRelease: () => () => {},
  }
})

import { downloadDecryptedFile } from '@/lib/hooks/useDecryptedFile'
import { MessageExtrasView } from './message-extras'

afterEach(() => cleanup())

describe('MessageExtrasView', () => {
  it('renders live tool status rows', () => {
    render(<MessageExtrasView position="before" extras={{
      tools: [
        { type: 'web_search', query: 'cats', status: 'running' },
        { type: 'web_search', query: 'dogs', status: 'done' },
        { type: 'generate_image', status: 'error' },
      ],
    }} />)
    const rows = within(screen.getByTestId('tool-status')).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual([
      'Searching the web for “cats”…',
      'Searched the web for “dogs”',
      'Image generation failed',
    ])
    expect(rows[0]).toHaveAttribute('data-status', 'running')
  })

  it('renders citations as a numbered sources strip without third-party icons', () => {
    render(<MessageExtrasView position="after" extras={{
      citations: [{ url: 'https://www.example.com/a', title: 'Example A', snippet: 'snip' }, { url: 'https://other.org/b' }],
    }} />)
    const strip = screen.getByTestId('message-sources')
    const links = within(strip).getAllByRole('link')
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('href', 'https://www.example.com/a')
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer')
    expect(links[0]).toHaveTextContent('Example A')
    expect(links[1]).toHaveTextContent('other.org')
    expect(strip.querySelector('img')).toBeNull()
  })

  it('renders generated images (thumbnail first) and opens the lightbox with a download', () => {
    render(<MessageExtrasView position="before" extras={{
      images: [{ file_id: 'g1', thumbnail_id: 'g1t', prompt: 'a fox', model: 'img' }],
    }} />)
    const image = screen.getByTestId('generated-image')
    expect(image.querySelector('img')).toHaveAttribute('src', 'blob:g1t')
    fireEvent.click(screen.getByRole('button', { name: 'Open a fox' }))
    const lightbox = screen.getByTestId('image-lightbox')
    expect(within(lightbox).getByRole('img')).toHaveAttribute('src', 'blob:g1')
    expect(within(lightbox).getByRole('button', { name: /Download/ })).toBeEnabled()
  })

  it('lets only a single image load its full version; grid cells keep the thumbnail', () => {
    const observed: Element[] = []
    vi.stubGlobal('IntersectionObserver', class {
      observe(target: Element) { observed.push(target) }
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    })
    try {
      const single = render(<MessageExtrasView position="before" extras={{
        images: [{ file_id: 'g1', thumbnail_id: 'g1t', prompt: 'a fox', model: 'img' }],
      }} />)
      // The single image is watched for its size on screen.
      expect(observed).toEqual([single.container.querySelector('img')])
      single.unmount()
      observed.length = 0
      render(<MessageExtrasView position="before" extras={{
        images: ['a', 'b', 'c'].map((id) => ({ file_id: id, thumbnail_id: `${id}t`, prompt: id, model: 'img' })),
      }} />)
      expect(screen.getAllByTestId('generated-image')).toHaveLength(3)
      expect(observed).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('renders image attachments, file chips and deleted files', () => {
    render(<MessageExtrasView position="before" extras={{
      attachments: [
        { file_id: 'gone', name: 'old.png', mime: 'image/png', size: 5, kind: 'image' },
        { file_id: 'f2', name: 'report.pdf', mime: 'application/pdf', size: 2048, kind: 'pdf' },
      ],
    }} />)
    expect(screen.getByTestId('attachment-image')).toHaveTextContent('File deleted')
    const chip = screen.getByTestId('attachment-chip')
    expect(chip).toHaveTextContent('report.pdf')
    expect(chip).toHaveTextContent('PDF · 2.0 KB')
    fireEvent.click(chip)
    expect(downloadDecryptedFile).toHaveBeenCalledWith('f2', 'report.pdf')
  })
})
