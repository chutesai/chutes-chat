import { create } from 'zustand'
import type { VideoJobPhase } from '@/lib/media-jobs'

/**
 * The running video jobs, one entry per run: shown above the composer of
 * their chat with the status, the time since the start and Stop. A run
 * keeps going when the user opens another chat, so each entry carries its
 * own controller and only its run changes or ends it. A job the user
 * stopped waiting for stays listed (`stopping`) until it has ended.
 */
export interface LiveMediaJob {
  runId: string
  requestId: string
  chatId: string
  model: string
  jobId?: string
  phase: VideoJobPhase | 'starting' | 'saving'
  /** The question before a stop is open. */
  asking?: boolean
  stopping?: boolean
  /** It ended by itself without a video and is only read once more for how: nothing is shown until that is known. */
  ended?: boolean
  /** This browser's storage is full or blocked: a reload loses sight of the job. */
  unkept?: boolean
  /** `Date.now()` when the request was sent. */
  startedAt: number
  controller: AbortController
}

interface MediaJobState {
  jobs: Record<string, LiveMediaJob>
  start: (job: LiveMediaJob) => void
  update: (runId: string, patch: Partial<Omit<LiveMediaJob, 'runId' | 'chatId' | 'controller'>>) => void
  finish: (runId: string) => void
}

export const useMediaJobStore = create<MediaJobState>((set) => ({
  jobs: {},
  start: (job) => set((s) => ({ jobs: { ...s.jobs, [job.runId]: job } })),
  update: (runId, patch) => set((s) => (s.jobs[runId] ? { jobs: { ...s.jobs, [runId]: { ...s.jobs[runId], ...patch } } } : s)),
  finish: (runId) => set((s) => {
    if (!s.jobs[runId]) return s
    const { [runId]: _done, ...rest } = s.jobs
    return { jobs: rest }
  }),
}))
