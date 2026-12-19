import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/file-decryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-decryption')>()
  return {
    ...actual,
    getDecryptedFileUrl: vi.fn(),
    peekDecryptedFileUrl: vi.fn(() => undefined),
    peekFileMetadata: vi.fn(() => undefined),
    isLiveBlobUrl: vi.fn(() => false),
    releaseDecryptedFile: vi.fn(),
  }
})

import { auth } from '@/lib/auth'
import { getDecryptedFileUrl, isLiveBlobUrl, peekDecryptedFileUrl, releaseDecryptedFile } from '@/lib/file-decryption'
import { _fullImageSlotsHeld, MAX_FULL_IMAGES } from '@/lib/full-image-slots'
import { EncryptedImage } from './encrypted-image'

interface Watcher { callback: (entries: unknown[]) => void; target?: Element; disconnected: boolean }
const visibilityWatchers: Watcher[] = []
const resizeWatchers: Watcher[] = []

function watcherClass(list: Watcher[]) {
  return class {
    private readonly watcher: Watcher
    constructor(callback: (entries: unknown[]) => void) {
      this.watcher = { callback, disconnected: false }
      list.push(this.watcher)
    }
    observe(target: Element) { this.watcher.target = target }
    unobserve() {}
    disconnect() { this.watcher.disconnected = true }
    takeRecords() { return [] }
  }
}

function live(list: Watcher[], target?: Element) {
  return list.filter((w) => !w.disconnected && (!target || w.target === target))
}

/** An image (or every image) enters or leaves the viewport. */
function setVisible(visible: boolean, target?: Element) {
  for (const w of live(visibilityWatchers, target)) act(() => w.callback([{ isIntersecting: visible, target: w.target }]))
}

function resized() {
  for (const w of live(resizeWatchers)) act(() => w.callback([{ target: w.target }]))
}

/** Lay out the <img>: its decoded size and its box in CSS pixels. */
function layout(img: HTMLElement, natural: [number, number], box: [number, number]) {
  const set = (name: string, value: number) => Object.defineProperty(img, name, { value, configurable: true })
  set('naturalWidth', natural[0])
  set('naturalHeight', natural[1])
  set('clientWidth', box[0])
  set('clientHeight', box[1])
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  visibilityWatchers.length = 0
  resizeWatchers.length = 0
  vi.stubGlobal('IntersectionObserver', watcherClass(visibilityWatchers))
  vi.stubGlobal('ResizeObserver', watcherClass(resizeWatchers))
  Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })
  vi.spyOn(auth, 'getUser').mockReturnValue({ id: 'user-1' } as ReturnType<typeof auth.getUser>)
  vi.mocked(getDecryptedFileUrl).mockImplementation(async (id: string) => ({
    url: `blob:${id}`,
    metadata: { name: `${id}.jpg`, mime: 'image/jpeg', size: 1, kind: 'image' },
  }))
  vi.mocked(peekDecryptedFileUrl).mockReturnValue(undefined)
  vi.mocked(isLiveBlobUrl).mockReturnValue(false)
})

afterEach(() => {
  cleanup()
  // Unmounting gives every slot back.
  expect(_fullImageSlotsHeld()).toBe(0)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.mocked(getDecryptedFileUrl).mockReset()
  vi.mocked(releaseDecryptedFile).mockReset()
  delete (HTMLImageElement.prototype as { decode?: unknown }).decode
  Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true })
})

function decrypted(): string[] {
  return vi.mocked(getDecryptedFileUrl).mock.calls.map((call) => call[0])
}

/** A single image shown whole (what ImageGrid passes `upgrade` for). */
async function renderThumbnail(props: Partial<React.ComponentProps<typeof EncryptedImage>> = {}, ids = { thumb: 'thumb', full: 'full' }) {
  const alt = `${ids.thumb} alt`
  render(<EncryptedImage fileId={ids.thumb} fallbackFileId={ids.full} upgrade alt={alt} testId="image" {...props} />)
  const img = await screen.findByRole('img', { name: alt })
  expect(img).toHaveAttribute('src', `blob:${ids.thumb}`)
  expect(img).toHaveAttribute('data-image', 'thumbnail')
  return img
}

/** The decoded original's width, as `new Image()` reports it once decoded. */
function decodedOriginalWidth(width: number) {
  Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value: () => Promise.resolve() })
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockImplementation(function (this: HTMLImageElement) {
    return this.src.startsWith('blob:full') ? width : 0
  })
}

describe('EncryptedImage: thumbnail to full image', () => {
  it('swaps in the full image when the visible box needs more pixels than the thumbnail has', async () => {
    const img = await renderThumbnail()
    layout(img, [256, 256], [384, 384]) // 768 device px for 256: 3×
    setVisible(true)
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:full'))
    expect(img).toHaveAttribute('data-image', 'full')
    expect(screen.getByRole('img', { name: 'thumb alt' })).toBe(img) // the same element: no remount, no blank frame
    expect(decrypted()).toEqual(['thumb', 'full'])
    expect(_fullImageSlotsHeld()).toBe(1)
    // The thumbnail stays cached (the image may go back to it); nothing watches the size any more.
    expect(releaseDecryptedFile).not.toHaveBeenCalled()
    expect(live(resizeWatchers)).toHaveLength(0)
  })

  it('never upgrades an image shown cropped (a grid cell, a library card)', async () => {
    const img = await renderThumbnail({ upgrade: false })
    layout(img, [512, 288], [144, 144]) // a wide thumbnail in a square cell at 2×
    setVisible(true)
    resized()
    await settle()
    expect(img).toHaveAttribute('src', 'blob:thumb')
    expect(decrypted()).toEqual(['thumb'])
    expect(live(visibilityWatchers)).toHaveLength(0)
  })

  it('keeps the thumbnail when the box needs no more than 1.25× its pixels', async () => {
    const img = await renderThumbnail()
    layout(img, [512, 512], [300, 300]) // 600 device px for 512: 1.17×
    setVisible(true)
    resized()
    await settle()
    expect(img).toHaveAttribute('src', 'blob:thumb')
    expect(decrypted()).toEqual(['thumb'])
    expect(_fullImageSlotsHeld()).toBe(0)
  })

  it('upgrades only once the image is visible', async () => {
    const img = await renderThumbnail()
    layout(img, [256, 256], [384, 384])
    setVisible(false)
    resized()
    await settle()
    expect(decrypted()).toEqual(['thumb'])
    setVisible(true)
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:full'))
  })

  it('checks again when the box grows', async () => {
    const img = await renderThumbnail()
    layout(img, [512, 384], [240, 180])
    setVisible(true)
    await settle()
    expect(decrypted()).toEqual(['thumb'])
    layout(img, [512, 384], [480, 360]) // the side panel widened: 960 device px for 512
    resized()
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:full'))
  })

  it('keeps a thumbnail that is already the full size (known width)', async () => {
    const img = await renderThumbnail({ width: 300, height: 300 })
    layout(img, [300, 300], [384, 384])
    setVisible(true)
    await settle()
    expect(img).toHaveAttribute('src', 'blob:thumb')
    expect(decrypted()).toEqual(['thumb'])
  })

  it('keeps the thumbnail, and frees the slot, when the decoded original is no larger', async () => {
    decodedOriginalWidth(256)
    const img = await renderThumbnail()
    layout(img, [256, 256], [384, 384])
    setVisible(true)
    await waitFor(() => expect(decrypted()).toEqual(['thumb', 'full']))
    await settle()
    expect(img).toHaveAttribute('src', 'blob:thumb')
    expect(_fullImageSlotsHeld()).toBe(0)
    // And it doesn't try again.
    resized()
    setVisible(true)
    await settle()
    expect(decrypted()).toEqual(['thumb', 'full'])
  })

  it('swaps only after the full image has decoded, and not at all when it fails to', async () => {
    let finish: (ok: boolean) => void = () => {}
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: () => new Promise<void>((resolve, reject) => { finish = (ok) => (ok ? resolve() : reject(new Error('EncodingError'))) }),
    })
    const img = await renderThumbnail()
    layout(img, [256, 256], [384, 384])
    setVisible(true)
    await waitFor(() => expect(decrypted()).toEqual(['thumb', 'full']))
    await settle()
    expect(img).toHaveAttribute('src', 'blob:thumb') // still decoding: the thumbnail stays
    await act(async () => finish(true))
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:full'))

    cleanup()
    const second = await renderThumbnail({}, { thumb: 'thumb2', full: 'full2' })
    layout(second, [256, 256], [384, 384])
    setVisible(true)
    await waitFor(() => expect(decrypted()).toContain('full2'))
    await settle()
    await act(async () => finish(false))
    await settle()
    expect(second).toHaveAttribute('src', 'blob:thumb2')
    expect(_fullImageSlotsHeld()).toBe(0)
  })

  it('keeps the thumbnail, without an error, when the full image fails to decrypt', async () => {
    vi.mocked(getDecryptedFileUrl).mockImplementation(async (id: string) => {
      if (id === 'full') throw new Error('nope')
      return { url: `blob:${id}`, metadata: { name: `${id}.jpg`, mime: 'image/jpeg', size: 1, kind: 'image' } }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const img = await renderThumbnail()
    layout(img, [256, 256], [384, 384])
    setVisible(true)
    await settle()
    expect(decrypted()).toEqual(['thumb', 'full'])
    expect(img).toHaveAttribute('src', 'blob:thumb')
    expect(screen.getByTestId('image')).toHaveAttribute('data-state', 'ready')
    expect(_fullImageSlotsHeld()).toBe(0)
  })

  it('stops watching when it unmounts', async () => {
    const img = await renderThumbnail()
    layout(img, [512, 512], [300, 300])
    expect(live(visibilityWatchers)).toHaveLength(1)
    expect(live(resizeWatchers)).toHaveLength(1)
    cleanup()
    expect(live(visibilityWatchers)).toHaveLength(0)
    expect(live(resizeWatchers)).toHaveLength(0)
  })

  it('does nothing extra for a single file (no full image to load)', async () => {
    render(<EncryptedImage fileId="only" upgrade alt="a fox" />)
    const img = await screen.findByRole('img', { name: 'a fox' })
    expect(img).toHaveAttribute('src', 'blob:only')
    expect(img).not.toHaveAttribute('data-image')
    expect(live(visibilityWatchers)).toHaveLength(0)
  })
})

describe('EncryptedImage: at most MAX_FULL_IMAGES full images at once', () => {
  it('makes the next image wait while every full image is on screen, then takes the slot of one that left', async () => {
    const imgs: HTMLElement[] = []
    for (let i = 0; i < MAX_FULL_IMAGES; i += 1) {
      const img = await renderThumbnail({}, { thumb: `thumb${i}`, full: `full${i}` })
      layout(img, [256, 256], [384, 384])
      setVisible(true, img)
      await waitFor(() => expect(img).toHaveAttribute('src', `blob:full${i}`))
      setVisible(true, img) // the slot's own watcher: on screen
      imgs.push(img)
    }
    expect(_fullImageSlotsHeld()).toBe(MAX_FULL_IMAGES)

    const next = await renderThumbnail({}, { thumb: 'thumbN', full: 'fullN' })
    layout(next, [256, 256], [384, 384])
    setVisible(true, next)
    await settle()
    expect(next).toHaveAttribute('src', 'blob:thumbN')
    expect(decrypted()).not.toContain('fullN')

    // The second image scrolls away: the waiting one takes its slot, and it goes back to its thumbnail.
    setVisible(false, imgs[1])
    await waitFor(() => expect(next).toHaveAttribute('src', 'blob:fullN'))
    await waitFor(() => expect(imgs[1]).toHaveAttribute('src', 'blob:thumb1'))
    expect(releaseDecryptedFile).toHaveBeenCalledWith('full1', 'blob:full1')
    expect(imgs[0]).toHaveAttribute('src', 'blob:full0')
    expect(_fullImageSlotsHeld()).toBe(MAX_FULL_IMAGES)
  })
})
