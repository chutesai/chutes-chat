import React from 'react'
import { ImageOff, RotateCw } from 'lucide-react'
import { claimFullImageSlot, onFullImageSlotFree, type FullImageSlot } from '@/lib/full-image-slots'
import { useDecryptedFileUrl, useFileRelease } from '@/lib/hooks/useDecryptedFile'
import { coverUpscale, FULL_IMAGE_UPSCALE_LIMIT } from '@/lib/media'
import { cn } from '../ui'

export interface EncryptedImageProps {
  /** The file to show (usually the thumbnail). */
  fileId: string
  /** The full image, when `fileId` is its thumbnail: shown when `fileId` is missing or fails. */
  fallbackFileId?: string
  /**
   * Replace the thumbnail with `fallbackFileId` once its box on screen needs
   * more pixels than the thumbnail has. Only for an image shown whole (its
   * box has the image's aspect ratio): a cropped grid cell measures against
   * the thumbnail's short side and would load nearly every original.
   */
  upgrade?: boolean
  alt: string
  className?: string
  imgClassName?: string
  /** Intrinsic size (of the full image), for a stable placeholder. */
  width?: number
  height?: number
  onClick?: () => void
  testId?: string
}

/**
 * An image stored encrypted: decrypted in the browser into a blob URL
 * (lib/file-decryption.ts). Shows a placeholder while loading, "File
 * deleted" when the file is gone, and a retry on failure.
 *
 * Sharpness (`upgrade`): the thumbnail shows first. While it is on screen
 * and its box needs more than FULL_IMAGE_UPSCALE_LIMIT device pixels per
 * thumbnail pixel (checked again on every resize), it takes one of the
 * MAX_FULL_IMAGES slots (lib/full-image-slots.ts); the full image is then
 * decrypted, decoded off screen and swapped into the same <img>, unless it
 * is no larger than the thumbnail. When another image needs the slot while
 * this one is off screen, it goes back to its thumbnail and releases the
 * full image's URL.
 */
export function EncryptedImage({
  fileId,
  fallbackFileId,
  upgrade = false,
  alt,
  className,
  imgClassName,
  width,
  height,
  onClick,
  testId,
}: EncryptedImageProps) {
  const key = `${fileId}\n${fallbackFileId ?? ''}`
  const hasFull = Boolean(fallbackFileId && fallbackFileId !== fileId)
  // By key: the image whose full version is wanted (it holds `slot`), the one it can't be had for (no larger, or
  // failed), and the full version once decoded and shown.
  const [wanted, setWanted] = React.useState<string | null>(null)
  const [skipped, setSkipped] = React.useState<string | null>(null)
  const [swapped, setSwapped] = React.useState<{ key: string; url: string } | null>(null)
  const [slot, setSlot] = React.useState<FullImageSlot | null>(null)
  const [imgEl, setImgEl] = React.useState<HTMLImageElement | null>(null)

  const primary = useDecryptedFileUrl(fileId)
  const useFallback = hasFull && (primary.status === 'deleted' || primary.status === 'error')
  const upgrading = upgrade && hasFull && !useFallback && wanted === key
  const full = useDecryptedFileUrl(fallbackFileId, useFallback || upgrading)
  const state = useFallback ? full : primary
  const shownFull = upgrading && swapped?.key === key ? swapped.url : undefined
  const ratio = width && height ? `${width} / ${height}` : undefined

  // The full image's URL while it is on screen, for giving it back when the slot goes to another image.
  const shownFullRef = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    shownFullRef.current = shownFull
  }, [shownFull])
  const release = useFileRelease()

  // Watch the thumbnail while it is the one on screen: visible and too small for its box → claim a slot, want the
  // full image.
  const watching = upgrade && hasFull && !useFallback && !upgrading && skipped !== key && state.status === 'ready'
  React.useEffect(() => {
    if (!watching || !imgEl) return
    const el = imgEl
    let visible = typeof IntersectionObserver === 'undefined'
    let claimed = false
    let waiting: (() => void) | null = null
    const giveUp = () => {
      // Another image took the slot while this one was off screen: back to the thumbnail.
      const url = shownFullRef.current
      if (url && fallbackFileId) release(fallbackFileId, url)
      setSlot(null)
      setWanted(null)
      setSwapped(null)
    }
    const check = () => {
      if (!visible || claimed) return
      const natural = { width: el.naturalWidth, height: el.naturalHeight }
      const upscale = coverUpscale({ width: el.clientWidth, height: el.clientHeight }, natural, window.devicePixelRatio)
      if (upscale <= FULL_IMAGE_UPSCALE_LIMIT) return
      // A thumbnail as large as the original (a small image): nothing sharper to load.
      if (width && natural.width >= width) return
      const taken = claimFullImageSlot(giveUp)
      if (!taken) {
        // Every slot's image is on screen: try again when one leaves.
        waiting ??= onFullImageSlotFree(check)
        return
      }
      claimed = true
      setSlot(taken)
      setWanted(key)
    }
    const visibility = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver((entries) => {
        visible = entries[entries.length - 1]?.isIntersecting ?? visible
        check()
      })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check)
    visibility?.observe(el)
    resize?.observe(el)
    el.addEventListener('load', check)
    check()
    return () => {
      visibility?.disconnect()
      resize?.disconnect()
      el.removeEventListener('load', check)
      waiting?.()
    }
  }, [watching, imgEl, key, width, fallbackFileId, release])

  // While the slot is held: tell it whether the image is on screen, and give it back when this ends (unmount, back to
  // the thumbnail, or no upgrade after all).
  React.useEffect(() => {
    if (!slot) return
    const visibility = typeof IntersectionObserver === 'undefined' || !imgEl
      ? null
      : new IntersectionObserver((entries) => {
        const last = entries[entries.length - 1]
        if (last) slot.setVisible(last.isIntersecting)
      })
    if (imgEl) visibility?.observe(imgEl)
    return () => {
      visibility?.disconnect()
      slot.release()
    }
  }, [slot, imgEl])

  // No full image after all (it failed to decrypt or decode, or is no larger than the thumbnail): keep the
  // thumbnail, without an error, and free the slot.
  const skip = React.useCallback(() => {
    setSkipped(key)
    setSlot(null)
    setWanted(null)
  }, [key])
  const fullFailed = upgrading && (full.status === 'error' || full.status === 'deleted')
  React.useEffect(() => {
    if (fullFailed) skip()
  }, [fullFailed, skip])

  // Decode the full image off screen first, so the <img> goes from the thumbnail to it without a blank frame.
  const fullUrl = upgrading && full.status === 'ready' ? full.url : undefined
  React.useEffect(() => {
    if (!fullUrl) return
    let cancelled = false
    const probe = new Image()
    const show = () => {
      if (cancelled) return
      const thumbnailWidth = imgEl?.naturalWidth ?? 0
      if (probe.naturalWidth > 0 && thumbnailWidth > 0 && probe.naturalWidth <= thumbnailWidth) skip()
      else setSwapped({ key, url: fullUrl })
    }
    probe.src = fullUrl
    if (typeof probe.decode === 'function') {
      probe.decode().then(show, () => {
        if (!cancelled) skip()
      })
    } else show()
    return () => {
      cancelled = true
    }
  }, [fullUrl, key, imgEl, skip])

  if (state.status === 'deleted') {
    return (
      <div
        className={cn('flex items-center justify-center gap-1.5 border border-dashed border-border bg-surface p-3 text-xs text-muted', className)}
        style={{ aspectRatio: ratio }}
        data-testid={testId}
        data-state="deleted"
      >
        <ImageOff className="h-4 w-4" /> File deleted
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div
        className={cn('flex flex-col items-center justify-center gap-1 border border-border bg-surface p-3 text-xs text-muted', className)}
        style={{ aspectRatio: ratio }}
        data-testid={testId}
        data-state="error"
      >
        <span>Couldn&apos;t decrypt this image.</span>
        <button type="button" onClick={state.retry} className="inline-flex items-center gap-1 text-fg hover:underline">
          <RotateCw className="h-3 w-3" /> Retry
        </button>
      </div>
    )
  }
  if (state.status !== 'ready' || !state.url) {
    return (
      <div
        aria-label="Decrypting image"
        className={cn('animate-pulse bg-surface', className)}
        style={{ aspectRatio: ratio ?? '4 / 3' }}
        data-testid={testId}
        data-state="loading"
      />
    )
  }
  // Which of a thumbnail/full pair is on screen (no attribute for a single file).
  const shows = hasFull ? (shownFull || useFallback ? 'full' : 'thumbnail') : undefined
  const img = (
    <img
      ref={setImgEl}
      src={shownFull ?? state.url}
      alt={alt}
      className={cn('block h-full w-full object-cover', imgClassName)}
      draggable={false}
      data-image={shows}
    />
  )
  if (!onClick) {
    return <div className={className} style={{ aspectRatio: ratio }} data-testid={testId} data-state="ready">{img}</div>
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Open ${alt}`}
      className={cn('block overflow-hidden', className)}
      style={{ aspectRatio: ratio }}
      data-testid={testId}
      data-state="ready"
    >
      {img}
    </button>
  )
}
