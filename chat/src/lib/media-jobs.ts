/**
 * A video job on a media model, start to bytes:
 *
 *   POST /media/generate → {job} → GET /media/jobs/{id} every few seconds →
 *   succeeded → GET /media/jobs/{id}/artifacts/{index} → the video's bytes
 *
 * A job has a status but no progress, so the caller shows the status and the
 * time since the start. An accepted request to cancel doesn't end a job: it
 * can still finish and be charged, so only the job's own status counts as its
 * end. Aborting the signal stops waiting and leaves the job alone.
 */

import * as api from './api'
import { formatUsd } from './media-pricing'
import { RESULT_HOURS, unwatchedVideoJobs, updateVideoJob } from './pending-video-jobs'

export const POLL_INTERVAL_MS = 5_000
export const FIRST_POLL_MS = 3_000
/** Stop waiting after this long; a retry keeps waiting for the same job. */
export const JOB_TIMEOUT_MS = 30 * 60_000
/** Consecutive failed status reads before giving up (a retry resumes). */
const MAX_POLL_FAILURES = 6
/** The charge is settled just after a job has ended: how often to look for it again. */
const CHARGE_READS = 3
const ENDED_WITHOUT_VIDEO = ['failed', 'expired', 'cancelled']

export const STOP_WARNING = 'Stop waiting? The video may still be finished and charged.'
export const FINISHED_ANYWAY = 'The video was finished and charged anyway.'

/** The request was sent before and its answer was lost: the job it started has ended without a video since. */
export class EarlierJobEnded extends Error {}

export type VideoJobPhase = 'queued' | 'generating' | 'downloading'

export interface VideoJobUpdate {
  jobId: string
  phase: VideoJobPhase
}

export class MediaJobError extends Error {
  constructor(
    message: string,
    /** Set when the job may still finish, or has: a retry gets that video instead of starting a new one. */
    public readonly jobId?: string,
    public readonly status?: number,
  ) {
    super(message)
    this.name = 'MediaJobError'
  }
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const isAbort = (err: unknown) => (err as { name?: string })?.name === 'AbortError'

export function phaseOf(status: string): VideoJobPhase {
  return status === 'running' ? 'generating' : 'queued'
}

/** "until Jan 2, 3:04 AM", or nothing when the API gives no time. */
export function downloadUntil(expiresAt: string | null | undefined): string {
  const time = expiresAt ? new Date(expiresAt) : null
  return time && !Number.isNaN(time.getTime())
    ? `until ${time.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    : ''
}

/** A finished job whose file is gone, with what making the video again means for the charge. */
export function videoExpired(job: api.MediaJob, expiresAt: string | null | undefined): string {
  const until = downloadUntil(expiresAt)
  const free = job.charge === 0
  return `The video was made${free ? '' : ' and charged'}, but it has expired${until && `: it could be downloaded ${until}`}. Making it again ${free ? 'starts a new job' : 'is charged again'}.`
}

/** The job with its charge, or as it is after a few more looks. */
async function settled(job: api.MediaJob, signal: AbortSignal, pollMs = 1_500): Promise<api.MediaJob> {
  for (let read = 0; job.charge == null && read < CHARGE_READS; read += 1) {
    try {
      await wait(pollMs, signal)
      job = await api.getMediaJob(job.id, signal)
    } catch {
      break
    }
  }
  return job
}

/** The sentence for a job that ended without a video. */
function endedWithout(job: api.MediaJob): MediaJobError {
  const cost = job.charge == null ? 'The charge isn’t settled yet.' : job.charge > 0 ? `You were charged ${formatUsd(job.charge)}.` : 'You weren’t charged.'
  if (job.status === 'cancelled') return new MediaJobError(`The job was cancelled. ${cost}`)
  if (job.status === 'expired') return new MediaJobError(`The job expired before the video was made. ${cost}`)
  return new MediaJobError(`This video couldn’t be made. ${cost} If it happens again, change the description.`)
}

/** Wait until the job ends. Resolves a finished job; throws a MediaJobError for one that ended without a video. */
export async function followVideoJob(jobId: string, options: {
  signal: AbortSignal
  onUpdate?: (update: VideoJobUpdate) => void
  pollMs?: number
  firstPollMs?: number
  timeoutMs?: number
}): Promise<api.MediaJob> {
  const deadline = Date.now() + (options.timeoutMs ?? JOB_TIMEOUT_MS)
  let failures = 0
  let delay = options.firstPollMs ?? FIRST_POLL_MS
  for (;;) {
    await wait(delay, options.signal)
    delay = options.pollMs ?? POLL_INTERVAL_MS
    let job: api.MediaJob
    try {
      job = await api.getMediaJob(jobId, options.signal)
      failures = 0
    } catch (err) {
      if (options.signal.aborted || isAbort(err)) throw abortError()
      // Only the job's own status ends it: a refused sign-in or an outage says nothing about the job.
      failures += 1
      if (failures >= MAX_POLL_FAILURES) {
        throw new MediaJobError('The job’s status couldn’t be read. The video may still be made; try again to look for it.', jobId, (err as { status?: number })?.status)
      }
      continue
    }
    if (job.status === 'succeeded') return job
    if (ENDED_WITHOUT_VIDEO.includes(job.status)) {
      job = await settled(job, options.signal, options.pollMs)
      if (options.signal.aborted) throw abortError()
      throw endedWithout(job)
    }
    options.onUpdate?.({ jobId, phase: phaseOf(job.status) })
    if (Date.now() > deadline) {
      throw new MediaJobError('The video is still being made. Try again to keep waiting for it.', jobId)
    }
  }
}

/**
 * After a reload nobody follows the jobs of the chats that aren't open. Look once how each stands, so that the list of
 * chats promises no video that will never come.
 */
export async function checkUnwatchedJobs(userId: string, live: ReadonlySet<string>): Promise<void> {
  for (const entry of unwatchedVideoJobs(userId, live)) {
    let job: api.MediaJob
    try {
      job = await api.getMediaJob(entry.jobId!)
    } catch {
      continue // Says nothing about the job.
    }
    const file = job.status === 'succeeded' ? job.artifacts.find((artifact) => artifact.available !== false) : undefined
    if (file) updateVideoJob(userId, entry.requestId, { expiresAt: file.expires_at ?? new Date(entry.startedAt + RESULT_HOURS * 60 * 60_000).toISOString() })
    else if (job.status === 'succeeded' || ENDED_WITHOUT_VIDEO.includes(job.status)) updateVideoJob(userId, entry.requestId, { ended: true })
  }
}

/** The file of a finished job. Throws when it has none, or none any more. */
export function videoArtifact(job: api.MediaJob): api.MediaJob['artifacts'][number] {
  const artifact = job.artifacts.find((a) => (a.content_type ?? '').startsWith('video/') || a.kind === 'video') ?? job.artifacts[0]
  if (!artifact) throw new MediaJobError('The job finished without a video. Making it again starts a new job.')
  if (artifact.available === false) throw new MediaJobError(videoExpired(job, artifact.expires_at))
  return artifact
}

export interface RunVideoJobOptions extends api.MediaGenerateParams {
  /** Wait for this job instead of starting a new one. */
  resumeJobId?: string
  /** The job request's idempotency key (kept for a retry of the same request). */
  requestId?: string
  /** This request id was sent before: a job that has already ended without a video is an `EarlierJobEnded`. */
  repeated?: boolean
  /** Stops waiting. The job goes on. */
  signal: AbortSignal
  onUpdate?: (update: VideoJobUpdate) => void
  /** The job is finished: its file and until when it can be downloaded, before the download starts. */
  onFinished?: (file: { index: number; expiresAt: string | null }) => void
  /** Don't download a larger video (an `ArtifactTooLargeError` says how large it is). */
  maxBytes?: number
  pollMs?: number
  firstPollMs?: number
  timeoutMs?: number
}

export interface VideoJobResult {
  bytes: Uint8Array
  mime: string
  jobId: string
  /** What the job cost, in USD; null when the API hasn't settled it yet. */
  charge: number | null
}

/** Run (or resume) a video job and return the video's bytes. */
export async function runVideoJob(options: RunVideoJobOptions): Promise<VideoJobResult> {
  const { signal } = options
  let jobId = options.resumeJobId
  if (!jobId) {
    // Not stopped half-way: a create that was accepted is a job that is charged when it finishes, so its id must come back.
    const created = await api.generateMedia({
      model: options.model,
      prompt: options.prompt,
      ...(options.duration ? { duration: options.duration } : {}),
      ...(options.resolution ? { resolution: options.resolution } : {}),
      ...(options.aspect_ratio ? { aspect_ratio: options.aspect_ratio } : {}),
      ...(options.sound !== undefined ? { sound: options.sound } : {}),
      ...(options.first_frame ? { first_frame: options.first_frame } : {}),
      ...(options.requestId ? { request_id: options.requestId } : {}),
    })
    if (!('job' in created) || !created.job?.id) throw new MediaJobError('The video model returned no job. Try again.')
    if (options.repeated && ENDED_WITHOUT_VIDEO.includes(created.job.status)) throw new EarlierJobEnded()
    jobId = created.job.id
    options.onUpdate?.({ jobId, phase: phaseOf(created.job.status) })
    if (signal.aborted) throw abortError()
  } else {
    options.onUpdate?.({ jobId, phase: 'queued' })
  }

  const job = await followVideoJob(jobId, options.resumeJobId ? { ...options, firstPollMs: options.firstPollMs ?? 0 } : options)
  const artifact = videoArtifact(job)
  options.onUpdate?.({ jobId, phase: 'downloading' })
  options.onFinished?.({ index: artifact.index, expiresAt: artifact.expires_at ?? null })
  let result: { bytes: Uint8Array; mime: string }
  try {
    result = await api.fetchMediaArtifact(jobId, artifact.index, signal, options.maxBytes, artifact.size_bytes)
  } catch (err) {
    if (signal.aborted || isAbort(err)) throw abortError()
    if (err instanceof api.ArtifactTooLargeError) throw err
    if ((err as { status?: number })?.status === 410) throw new MediaJobError(videoExpired(job, artifact.expires_at))
    throw new MediaJobError('The video couldn’t be downloaded.', jobId)
  }
  if (!result.mime.startsWith('video/') || result.bytes.length === 0) {
    throw new MediaJobError('The job’s file isn’t a video. Making it again starts a new job.')
  }
  return { ...result, jobId, charge: (await settled(job, signal, options.pollMs)).charge ?? null }
}
