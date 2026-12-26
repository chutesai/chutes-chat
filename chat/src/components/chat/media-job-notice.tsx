import React from 'react'
import { STOP_WARNING } from '@/lib/media-jobs'
import { useImageGenerationStore, type ImageGenerationFailure } from '@/lib/stores/imageGenerationStore'
import { useMediaJobStore, type LiveMediaJob } from '@/lib/stores/mediaJobStore'
import * as messageOps from '@/lib/stores/messageOperations'
import { SmallButton, Spinner, cn } from '../ui'

const PHASE_LABELS: Record<LiveMediaJob['phase'], string> = {
  starting: 'Starting',
  queued: 'Queued',
  generating: 'Generating',
  downloading: 'Downloading',
  saving: 'Saving',
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  return `${minutes}:${String(total % 60).padStart(2, '0')}`
}

/**
 * The open chat's running video jobs: each one's status and the time since
 * it started (a job reports no progress), and Stop. Stop asks first: a job
 * that was started may still be finished and charged. After it the composer
 * is free and the job is followed here until it has ended.
 */
export function MediaJobNotice({ chatId, modelName }: {
  chatId: string | null | undefined
  modelName: (id: string) => string
}) {
  const all = useMediaJobStore((s) => s.jobs)
  const jobs = Object.values(all).filter((job) => job.chatId === chatId && !job.ended)
  const [now, setNow] = React.useState(() => Date.now())
  const [closed, setClosed] = React.useState<string | null>(null)
  const running = jobs.length > 0
  React.useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!running) return null
  const ask = (job: LiveMediaJob, asking: boolean) => {
    // The focus goes along: to the safe answer, and back to Stop.
    setClosed(asking ? null : job.runId)
    useMediaJobStore.getState().update(job.runId, { asking })
  }
  return (
    <>
      {jobs.map((job) => {
        const waiting = job.phase === 'starting' || job.phase === 'queued' || job.phase === 'generating'
        return (
          <div key={job.runId} className="mb-2 flex flex-wrap items-center gap-2 border-l-2 border-copper bg-surface px-3 py-2 text-sm" data-testid="video-job-status">
            <Spinner className="h-3.5 w-3.5" />
            <span className="min-w-0 flex-1" role="status">
              {job.stopping ? (
                <>Stopping the video with <span className="font-medium">{modelName(job.model)}</span>. It may still be finished and charged.</>
              ) : (
                <>
                  Video with <span className="font-medium">{modelName(job.model)}</span>:{' '}
                  <span data-testid="video-job-phase">{PHASE_LABELS[job.phase]}</span>
                </>
              )}
            </span>
            {job.unkept ? <span className="order-last basis-full text-xs text-warning" data-testid="video-job-unkept">This browser can’t remember the video. If you leave or reload before it is done, it is lost here and may still be charged.</span> : null}
            <span className="font-mono text-[11px] tabular-nums text-muted" data-testid="video-job-elapsed">{formatElapsed(now - job.startedAt)}</span>
            {job.stopping || !waiting ? null : job.asking ? (
              <span className="flex basis-full flex-wrap items-center gap-2" role="group" aria-label="Stop this video">
                <span role="alert" className="min-w-0 flex-1 basis-[14rem]">{STOP_WARNING}</span>
                <SmallButton variant="secondary" disabled={!job.jobId} onClick={() => void messageOps.stopVideoJob(job.runId)}>Yes, stop</SmallButton>
                <SmallButton variant="primary" autoFocus onClick={() => ask(job, false)}>Keep waiting</SmallButton>
              </span>
            ) : (
              <SmallButton variant="ghost" autoFocus={closed === job.runId} onClick={() => ask(job, true)}>Stop</SmallButton>
            )}
          </div>
        )
      })}
    </>
  )
}

/** The last image or video of the open chat that failed, or something to know about one, with what can be done about it. */
export function MediaFailureNotice({ failure, modelName, disabled }: {
  failure: ImageGenerationFailure
  modelName: string
  disabled: boolean
}) {
  const retry = failure.action ?? (failure.info ? null : 'Retry')
  return (
    <div
      role={failure.info ? 'status' : 'alert'}
      className={cn('mb-2 flex flex-wrap items-center gap-2 border-l-2 px-3 py-2 text-sm', failure.info ? 'border-copper bg-surface' : 'border-danger bg-danger-surface')}
      data-testid={failure.info ? 'media-note' : 'image-generation-error'}
    >
      <span className="min-w-0 flex-1 basis-[14rem]">
        {failure.video || failure.info
          ? <><span className="font-medium">{modelName}</span>: {failure.message}</>
          : <>Image generation with <span className="font-medium">{modelName}</span> failed: {failure.message}</>}
      </span>
      {failure.download ? (
        <a
          href={failure.download.url}
          download={failure.download.name}
          className="inline-flex h-7 items-center bg-action px-2.5 text-xs font-medium text-action-fg hover:opacity-90"
          data-testid="media-download"
        >
          Download the video
        </a>
      ) : null}
      {retry ? (
        <SmallButton variant={failure.download ? 'secondary' : 'primary'} disabled={disabled} onClick={() => void messageOps.retryImageGeneration()}>{retry}</SmallButton>
      ) : null}
      <SmallButton variant="ghost" onClick={() => useImageGenerationStore.getState().setFailure(null)}>Dismiss</SmallButton>
    </div>
  )
}
