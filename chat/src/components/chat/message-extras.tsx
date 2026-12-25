import React from 'react'
import { AlertTriangle, Check, Download, FileText, Globe, Paperclip, Play } from 'lucide-react'
import { formatBytes } from '@/lib/attachments'
import { useDecryptedFileUrl, useFileDownloader } from '@/lib/hooks/useDecryptedFile'
import { peekDecryptedFileUrl } from '@/lib/file-decryption'
import { formatUsd } from '@/lib/media-pricing'
import { isGeneratedVideo, type Citation, type MessageAttachment, type MessageExtras, type MessageImage, type ToolRecord } from '@/lib/message-payload'
import { EncryptedImage } from '../files/encrypted-image'
import { Lightbox, type LightboxItem } from '../files/lightbox'
import { Spinner, cn } from '../ui'

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** The web sources a reply cited: a numbered strip under the reply (no third-party favicons). */
export function SourcesStrip({ citations }: { citations: Citation[] }) {
  if (citations.length === 0) return null
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="message-sources">
      <p className="eyebrow mb-2">Sources</p>
      <ol className="flex gap-2 overflow-x-auto pb-1">
        {citations.map((citation, index) => (
          <li key={`${citation.url}-${index}`} className="shrink-0">
            <a
              href={citation.url}
              target="_blank"
              rel="noopener noreferrer"
              title={citation.snippet || citation.title || citation.url}
              className="flex max-w-[15rem] items-start gap-2 border border-border bg-elevated px-2.5 py-1.5 text-xs text-fg hover:border-boundary hover:bg-surface"
            >
              <span className="mt-px shrink-0 font-mono text-[10.5px] tabular-nums text-copper">{String(index + 1).padStart(2, '0')}</span>
              <span className="min-w-0">
                <span className="block truncate">{citation.title || hostOf(citation.url)}</span>
                <span className="flex items-center gap-1 truncate font-mono text-[10px] text-muted">
                  <Globe className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  {hostOf(citation.url)}
                </span>
              </span>
            </a>
          </li>
        ))}
      </ol>
    </div>
  )
}

function toolLabel(tool: ToolRecord): string {
  const query = tool.query ? ` “${tool.query}”` : ''
  if (tool.type === 'web_search') {
    return tool.status === 'running' ? `Searching the web for${query}…`
      : tool.status === 'done' ? `Searched the web for${query}`
        : `Web search failed${query ? ` for${query}` : ''}`
  }
  if (tool.type === 'generate_video') {
    return tool.status === 'running' ? 'Generating a video…'
      : tool.status === 'done' ? 'Generated a video'
        : 'Video generation failed'
  }
  return tool.status === 'running' ? 'Generating an image…'
    : tool.status === 'done' ? 'Generated an image'
      : 'Image generation failed'
}

/** Live and stored tool status rows (web search, image generation). */
export function ToolStatusList({ tools }: { tools: ToolRecord[] }) {
  if (tools.length === 0) return null
  return (
    <ul className="mb-2 space-y-1" data-testid="tool-status">
      {tools.map((tool, index) => (
        <li
          key={`${tool.type}-${tool.query ?? ''}-${index}`}
          className={cn('flex items-center gap-2 font-mono text-[11px]', tool.status === 'error' ? 'text-warning' : 'text-muted')}
          data-status={tool.status}
        >
          {tool.status === 'running' ? <Spinner className="h-3 w-3" />
            : tool.status === 'error' ? <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.75} />
              : tool.type === 'web_search' ? <Globe className="h-3.5 w-3.5 text-copper" strokeWidth={1.75} /> : <Check className="h-3.5 w-3.5 text-copper" strokeWidth={1.75} />}
          <span className="truncate" title={tool.error}>
            {toolLabel(tool)}{tool.status === 'error' && tool.error ? `: ${tool.error}` : ''}
          </span>
        </li>
      ))}
    </ul>
  )
}

function FileChip({ attachment }: { attachment: MessageAttachment }) {
  const [state, setState] = React.useState<'idle' | 'busy' | 'deleted' | 'error'>('idle')
  const downloadFile = useFileDownloader()
  const download = async () => {
    setState('busy')
    try {
      await downloadFile(attachment.file_id, attachment.name)
      setState('idle')
    } catch (err) {
      setState((err as { status?: number })?.status === 404 ? 'deleted' : 'error')
    }
  }
  return (
    <button
      type="button"
      onClick={() => void download()}
      disabled={state === 'busy' || state === 'deleted'}
      title={state === 'deleted' ? 'This file was deleted' : `Download ${attachment.name}`}
      className="flex max-w-[16rem] items-center gap-2 border border-border bg-elevated px-2.5 py-1.5 text-left text-xs hover:border-boundary hover:bg-surface disabled:opacity-60"
      data-testid="attachment-chip"
    >
      {state === 'busy' ? <Spinner className="h-3.5 w-3.5" /> : attachment.kind === 'pdf' ? <FileText className="h-4 w-4 text-copper" strokeWidth={1.75} /> : <Paperclip className="h-4 w-4 text-copper" strokeWidth={1.75} />}
      <span className="min-w-0">
        <span className="block truncate text-fg">{attachment.name}</span>
        <span className="block font-mono text-[10px] text-muted">
          {state === 'deleted' ? 'File deleted' : state === 'error' ? 'Couldn’t decrypt; click to retry' : `${attachment.kind === 'pdf' ? 'PDF' : 'File'} · ${formatBytes(attachment.size)}`}
        </span>
      </span>
    </button>
  )
}

function ImageGrid({ items, onOpen, testId }: {
  items: Array<{ fileId: string; thumbId?: string; alt: string; width?: number; height?: number }>
  onOpen: (index: number) => void
  testId: string
}) {
  const single = items.length === 1
  return (
    <div className={cn('grid gap-2', single ? 'max-w-sm grid-cols-1' : 'max-w-md grid-cols-2 sm:grid-cols-3')}>
      {items.map((item, index) => (
        <EncryptedImage
          key={`${item.fileId}-${index}`}
          fileId={item.thumbId ?? item.fileId}
          fallbackFileId={item.fileId}
          // Only a single image is shown whole; grid cells crop it (components/files/encrypted-image.tsx).
          upgrade={single}
          alt={item.alt}
          width={single ? item.width : undefined}
          height={single ? item.height : undefined}
          className={cn('border border-border hover:border-boundary', single ? 'w-full' : 'aspect-square w-full')}
          onClick={() => onOpen(index)}
          testId={testId}
        />
      ))}
    </div>
  )
}

/** Generated images in a reply (thumbnail grid; click for the full image). */
export function GeneratedImages({ images, onOpen }: { images: MessageImage[]; onOpen: (index: number) => void }) {
  return (
    <div className="mb-2" data-testid="generated-images">
      <ImageGrid
        items={images.map((image) => ({ fileId: image.file_id, thumbId: image.thumbnail_id, alt: image.prompt || 'Generated image', width: image.width, height: image.height }))}
        onOpen={onOpen}
        testId="generated-image"
      />
    </div>
  )
}

/** Above this a video is fetched and decrypted only on a click: opening its chat must not cost a phone hundreds of megabytes. */
const LARGE_VIDEO_BYTES = 40 * 1024 * 1024

/** A generated video: decrypted into a blob URL for the player, with a download of the decrypted file. */
export function GeneratedVideo({ video, index }: { video: MessageImage; index: number }) {
  // One that was just made is still at hand and plays right away.
  const [wanted, setWanted] = React.useState(() => (video.size ?? 0) <= LARGE_VIDEO_BYTES || Boolean(peekDecryptedFileUrl(video.file_id)))
  const { url, status, retry } = useDecryptedFileUrl(video.file_id, wanted)
  const downloadFile = useFileDownloader()
  const [downloading, setDownloading] = React.useState(false)
  const name = `video-${index + 1}.${(video.mime ?? 'video/mp4').split('/')[1] ?? 'mp4'}`
  const download = async () => {
    setDownloading(true)
    try {
      await downloadFile(video.file_id, name)
    } finally {
      setDownloading(false)
    }
  }
  return (
    <figure className="max-w-md" data-testid="generated-video-item">
      <div className="flex aspect-video w-full items-center justify-center border border-border bg-surface">
        {status === 'ready' && url ? (
          <video src={url} controls playsInline preload="metadata" className="h-full w-full" aria-label={video.prompt || 'Generated video'} data-testid="generated-video" />
        ) : !wanted ? (
          <button
            type="button"
            onClick={() => setWanted(true)}
            className="inline-flex items-center gap-2 border border-border bg-bg px-3 py-2 text-sm text-fg hover:border-boundary"
            data-testid="generated-video-load"
          >
            <Play className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" /> Load video ({Math.round((video.size ?? 0) / (1024 * 1024))} MB)
          </button>
        ) : status === 'deleted' ? (
          <span className="font-mono text-[11px] text-muted">Video deleted</span>
        ) : status === 'error' ? (
          <button type="button" onClick={retry} className="font-mono text-[11px] text-warning hover:text-fg">Couldn’t decrypt; click to retry</button>
        ) : <Spinner className="h-4 w-4" />}
      </div>
      <figcaption className="mt-1 flex items-center gap-2 font-mono text-[10.5px] text-muted">
        <span className="min-w-0 flex-1 truncate">
          {[video.duration ? `${video.duration} s` : null, video.resolution, video.aspect_ratio, video.charge !== undefined ? `cost ${formatUsd(video.charge)}` : null].filter(Boolean).join(' · ')}
        </span>
        <button
          type="button"
          onClick={() => void download()}
          disabled={downloading || status === 'deleted'}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-reading hover:bg-surface hover:text-fg disabled:opacity-50"
          aria-label={`Download ${name}`}
        >
          {downloading ? <Spinner className="h-3 w-3" /> : <Download className="h-3.5 w-3.5" strokeWidth={1.75} />} Download
        </button>
      </figcaption>
    </figure>
  )
}

/**
 * Everything a message carries besides its text: attachments (user),
 * tool status, generated images and sources (replies). `position`
 * splits what goes above the text from what goes below it.
 */
export function MessageExtrasView({ extras, position }: { extras: MessageExtras; position: 'before' | 'after' }) {
  const [lightbox, setLightbox] = React.useState<{ items: LightboxItem[]; index: number } | null>(null)
  const attachments = extras.attachments ?? []
  const imageAttachments = attachments.filter((a) => a.kind === 'image')
  const fileAttachments = attachments.filter((a) => a.kind !== 'image')
  const generated = extras.images ?? []
  const images = generated.filter((item) => !isGeneratedVideo(item))
  const videos = generated.filter(isGeneratedVideo)

  const openAttachments = (index: number) => setLightbox({
    index,
    items: imageAttachments.map((a) => ({ fileId: a.file_id, name: a.name })),
  })
  const openGenerated = (index: number) => setLightbox({
    index,
    items: images.map((image, i) => ({ fileId: image.file_id, name: `image-${i + 1}.${(image.mime ?? 'image/png').split('/')[1] ?? 'png'}`, caption: image.prompt })),
  })

  let content: React.ReactNode = null
  if (position === 'before') {
    content = (
      <>
        {extras.tools?.length ? <ToolStatusList tools={extras.tools} /> : null}
        {attachments.length > 0 ? (
          <div className="mb-2 space-y-2" data-testid="message-attachments">
            {imageAttachments.length > 0 ? (
              <ImageGrid
                items={imageAttachments.map((a) => ({ fileId: a.file_id, thumbId: a.thumbnail_id, alt: a.name, width: a.width, height: a.height }))}
                onOpen={openAttachments}
                testId="attachment-image"
              />
            ) : null}
            {fileAttachments.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {fileAttachments.map((a) => <FileChip key={a.file_id} attachment={a} />)}
              </div>
            ) : null}
          </div>
        ) : null}
        {images.length > 0 ? <GeneratedImages images={images} onOpen={openGenerated} /> : null}
        {videos.length > 0 ? (
          <div className="mb-2 space-y-2" data-testid="generated-videos">
            {videos.map((video, index) => <GeneratedVideo key={`${video.file_id}-${index}`} video={video} index={index} />)}
          </div>
        ) : null}
      </>
    )
  } else if (extras.citations?.length) {
    content = <SourcesStrip citations={extras.citations} />
  }

  return (
    <>
      {content}
      {lightbox ? (
        <Lightbox
          items={lightbox.items}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onIndexChange={(index) => setLightbox((s) => (s ? { ...s, index } : s))}
        />
      ) : null}
    </>
  )
}

export function hasVisibleExtras(extras: MessageExtras, position: 'before' | 'after'): boolean {
  if (position === 'after') return Boolean(extras.citations?.length)
  return Boolean(extras.tools?.length || extras.attachments?.length || extras.images?.length)
}
