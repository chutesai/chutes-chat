/**
 * Video jobs whose video isn't in its chat yet. A job is paid for once it finishes, so a reload, a closed tab or a
 * failed save must not lose it: its id is kept here until the video is stored.
 *
 * Kept per account in this browser's storage and shown to that account only. Signing out removes them; a session that
 * ends by itself or a PIN reset doesn't, so a job can still be found after the next sign-in. An entry holds ids and the
 * video's settings, never the prompt (that is the chat's own message). An incognito chat's jobs are kept in this page's
 * memory only.
 */

import { isIncognitoChatId } from './incognito'
import type { VideoChoice } from './stores/imageGenerationStore'

export interface PendingVideoJob {
  /** The request's idempotency key: sent again, it gets the job this request started. */
  requestId: string
  /** Set once the job is confirmed. */
  jobId?: string
  chatId: string
  /** The stored user message the video goes under. */
  parentId: string
  model: string
  video: VideoChoice
  /** Another version of an existing reply. */
  isReroll?: boolean
  startedAt: number
  /** The user asked to stop it: it is followed in the background, because it may still be finished and charged. */
  stopping?: boolean
  /** Its video was being saved: if that never finished, the next attempt waits for a click. */
  saving?: boolean
  /** Until when a finished video can be downloaded. */
  expiresAt?: string
  /** It ended without a video. Its chat says so once it is opened. */
  ended?: boolean
  /** Its encrypted file, once that is uploaded: only the chat's message is missing. */
  file?: { file_id: string; mime: string; size: number; charge?: number }
  /** Its size in bytes when that is more than a chat stores: it is offered as a download until it expires. */
  tooLarge?: number
}

const KEY_PREFIX = 'chutes_chat_video_jobs:'
/** How long a finished video can be downloaded. The job's own answer has the exact time. */
export const RESULT_HOURS = 23
/** Entries of chats that are never opened again go after this; an older job only says that it expired. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000

const inMemory = new Map<string, PendingVideoJob>()

function isEntry(value: unknown): value is PendingVideoJob {
  const entry = value as PendingVideoJob | null
  return Boolean(entry && typeof entry === 'object'
    && typeof entry.requestId === 'string' && typeof entry.chatId === 'string' && typeof entry.parentId === 'string'
    && typeof entry.model === 'string' && typeof entry.startedAt === 'number' && entry.video && typeof entry.video === 'object'
    && (entry.jobId === undefined || typeof entry.jobId === 'string'))
}

function read(userId: string): PendingVideoJob[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY_PREFIX + userId) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(isEntry).filter((entry) => Date.now() - entry.startedAt < MAX_AGE_MS) : []
  } catch {
    return []
  }
}

function write(userId: string, entries: PendingVideoJob[]): boolean {
  try {
    if (entries.length === 0) localStorage.removeItem(KEY_PREFIX + userId)
    else localStorage.setItem(KEY_PREFIX + userId, JSON.stringify(entries))
    return true
  } catch {
    // Storage full or blocked: the job is followed as long as this page lives.
    return false
  }
}

/** Keep a job, or change what is kept of it. False when only this page keeps it. */
export function keepVideoJob(userId: string, entry: PendingVideoJob): boolean {
  if (!isIncognitoChatId(entry.chatId) && write(userId, [...read(userId).filter((kept) => kept.requestId !== entry.requestId), entry])) return true
  inMemory.set(entry.requestId, entry)
  return false
}

export function updateVideoJob(userId: string, requestId: string, patch: Partial<PendingVideoJob>): void {
  const memory = inMemory.get(requestId)
  if (memory) inMemory.set(requestId, { ...memory, ...patch })
  else write(userId, read(userId).map((kept) => (kept.requestId === requestId ? { ...kept, ...patch } : kept)))
}

/** The video is stored, or there will never be one. */
export function forgetVideoJob(userId: string, requestId: string): void {
  if (inMemory.delete(requestId)) return
  const entries = read(userId)
  if (entries.some((kept) => kept.requestId === requestId)) write(userId, entries.filter((kept) => kept.requestId !== requestId))
}

export function pendingVideoJobs(userId: string, chatId: string): PendingVideoJob[] {
  return [...inMemory.values(), ...read(userId)].filter((entry) => entry.chatId === chatId)
}

/** The jobs whose video is still being made or can still be downloaded. */
function openJobs(userId: string): PendingVideoJob[] {
  const oldest = Date.now() - (RESULT_HOURS + 1) * 60 * 60_000
  return [...inMemory.values(), ...read(userId)].filter((entry) => entry.startedAt > oldest && !entry.ended && !(entry.expiresAt && Date.parse(entry.expiresAt) < Date.now()))
}

/** The chats with a video that is still being made, or that waits to be saved while it can be downloaded. */
export function chatsWithVideos(userId: string): Set<string> {
  return new Set(openJobs(userId).map((entry) => entry.chatId))
}

const isReady = (entry: PendingVideoJob) => Boolean(entry.expiresAt || entry.saving || entry.file || entry.tooLarge)

/** The confirmed jobs that may still be running and that this page doesn't follow (`live`: the ones it does). */
export function unwatchedVideoJobs(userId: string, live: ReadonlySet<string>): PendingVideoJob[] {
  return openJobs(userId).filter((entry) => entry.jobId && !live.has(entry.requestId) && !isReady(entry))
}

/**
 * What the list of chats says about them: `ready` when a video is finished and waits for a click in its chat, else
 * `coming`. `live`: the requests that this page is following, whose video comes into its chat by itself.
 */
export function videoHints(userId: string, live: ReadonlySet<string>): Map<string, 'ready' | 'coming'> {
  const hints = new Map<string, 'ready' | 'coming'>()
  for (const entry of openJobs(userId)) {
    const ready = !live.has(entry.requestId) && isReady(entry)
    if (ready || !hints.has(entry.chatId)) hints.set(entry.chatId, ready ? 'ready' : 'coming')
  }
  return hints
}

export const SIGN_OUT_WARNING = 'A video is still being made, or waits to be saved or downloaded. If you sign out, Chat loses track of it, and it may still be charged.'

/** Explicit sign-out: nothing of any account's jobs stays in this browser. */
export function clearVideoJobs(): void {
  inMemory.clear()
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(KEY_PREFIX)) localStorage.removeItem(key)
  } catch {
    // Storage unavailable.
  }
}

/**
 * Hold a job for this tab, so two tabs with the same chat open don't both store its video. Resolves the release, or
 * null while another tab holds it. Without the Web Locks API every tab may hold it.
 */
export async function holdVideoJob(requestId: string): Promise<(() => void) | null> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return () => {}
  // This tab's own last hold may still be on its way out.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100))
    const release = await tryHold(locks, requestId)
    if (release) return release
  }
  return null
}

function tryHold(locks: LockManager, requestId: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    void locks.request(`chutes-chat-video:${requestId}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null)
        return undefined
      }
      return new Promise<void>((release) => resolve(release))
    }).catch(() => resolve(() => {}))
  })
}
