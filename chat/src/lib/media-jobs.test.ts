import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from './auth'
import { clearMediaModelCache, findMediaModel, generateImage, getMediaModels } from './api'
import { checkUnwatchedJobs, followVideoJob, MediaJobError, runVideoJob, videoExpired, type VideoJobUpdate } from './media-jobs'
import { chatsWithVideos, clearVideoJobs, keepVideoJob, pendingVideoJobs, videoHints } from './pending-video-jobs'
import { MAX_VIDEO_BYTES } from './file-upload'
import { describeMediaPrice, formatUsd, mayNotFit, MEDIA_TRUST_NOTE, videoBytes } from './media-pricing'

const JOB = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function stubFetch(route: Route) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return route(url, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return calls
}

const job = (status: string, extra: Record<string, unknown> = {}) => ({
  id: JOB, status, done: ['succeeded', 'failed', 'cancelled', 'expired'].includes(status), error: null, artifacts: [], ...extra,
})

const fast = { pollMs: 1, firstPollMs: 1 }

beforeEach(() => {
  auth.setCsrfToken('csrf-token')
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearMediaModelCache()
})

describe('checkUnwatchedJobs', () => {
  afterEach(() => clearVideoJobs())
  const none = new Set<string>()
  const keep = (id: string, patch: object = {}) => keepVideoJob('u', { requestId: `r-${id}`, jobId: id, chatId: `c-${id}`, parentId: 'p', model: 'example/video-model', video: {}, startedAt: Date.now(), ...patch })

  it('takes a failed video off the list, says that a finished one is ready, and leaves the rest', async () => {
    const until = new Date(Date.now() + 3600_000).toISOString()
    for (const id of ['failed', 'cancelled', 'expired', 'empty', 'done', 'undated', 'running', 'unread']) keep(id)
    keep('followed')
    keep('unconfirmed', { jobId: undefined })
    const file = { index: 0, content_type: 'video/mp4', kind: 'video', available: true }
    const calls = stubFetch((url) => {
      const id = url.split('/').at(-1)!
      if (id === 'unread') return json({ detail: 'x' }, 502)
      if (id === 'done') return json(job('succeeded', { artifacts: [{ ...file, expires_at: until }] }))
      if (id === 'undated') return json(job('succeeded', { artifacts: [file] }))
      return json(job(id === 'empty' ? 'succeeded' : id))
    })
    expect(videoHints('u', none).get('c-failed')).toBe('coming')
    await checkUnwatchedJobs('u', new Set(['r-followed']))
    expect(Object.fromEntries(videoHints('u', none))).toEqual({
      'c-done': 'ready', 'c-undated': 'ready', 'c-running': 'coming', 'c-unread': 'coming', 'c-followed': 'coming', 'c-unconfirmed': 'coming',
    })
    expect(calls.map((call) => call.url.split('/').at(-1))).not.toContain('followed')
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
    // The chat can still say what became of it, and signing out needs no warning for it.
    expect(pendingVideoJobs('u', 'c-failed')).toHaveLength(1)
    expect(chatsWithVideos('u').has('c-failed')).toBe(false)
    // What is known is not asked again.
    calls.length = 0
    await checkUnwatchedJobs('u', new Set(['r-followed']))
    expect(calls.map((call) => call.url.split('/').at(-1)).sort()).toEqual(['running', 'unread'])
  })
})

describe('runVideoJob', () => {
  it('creates the job, polls until it succeeds and downloads the video', async () => {
    let polls = 0
    const calls = stubFetch((url) => {
      if (url.endsWith('/media/generate')) return json({ job: { id: JOB, status: 'submitted', model: 'v', kind: 'video' } })
      if (url.endsWith(`/media/jobs/${JOB}`)) {
        polls += 1
        return json(polls < 2 ? job('running') : job('succeeded', { artifacts: [{ index: 0, content_type: 'video/mp4', kind: 'video' }] }))
      }
      if (url.endsWith(`/media/jobs/${JOB}/artifacts/0`)) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } })
      return json({ detail: 'unexpected' }, 500)
    })
    const updates: VideoJobUpdate[] = []
    const result = await runVideoJob({
      model: 'example/video-model', prompt: 'a fox', duration: 5, resolution: '720p', aspect_ratio: '16:9',
      signal: new AbortController().signal, onUpdate: (u) => updates.push(u), ...fast,
    })
    expect(result.mime).toBe('video/mp4')
    expect([...result.bytes]).toEqual([1, 2, 3])
    expect(calls[0].body).toMatchObject({ model: 'example/video-model', prompt: 'a fox', duration: 5, resolution: '720p', aspect_ratio: '16:9' })
    expect(typeof (calls[0].body as { request_id?: unknown }).request_id).toBe('string')
    expect(updates.map((u) => u.phase)).toEqual(['queued', 'generating', 'downloading'])
  })

  it('says how a job ended, and what it cost', async () => {
    const end = async (status: string, extra: Record<string, unknown> = {}) => {
      stubFetch((url) => (url.endsWith('/media/generate')
        ? json({ job: { id: JOB, status: 'submitted', model: 'v', kind: 'video' } })
        : json(job(status, { error: { code: 'failed', message: 'the reason of the job' }, ...extra }))))
      const error = await runVideoJob({ model: 'v', prompt: 'p', signal: new AbortController().signal, ...fast }).catch((e) => e)
      expect(error).toBeInstanceOf(MediaJobError)
      expect(error.jobId).toBeUndefined()
      return error.message
    }
    expect(await end('failed', { charge: 0 })).toBe('This video couldn’t be made. You weren’t charged. If it happens again, change the description.')
    expect(await end('failed', { charge: 0.05 })).toBe('This video couldn’t be made. You were charged $0.05. If it happens again, change the description.')
    expect(await end('cancelled', { charge: 0 })).toBe('The job was cancelled. You weren’t charged.')
    expect(await end('expired', { charge: 0 })).toBe('The job expired before the video was made. You weren’t charged.')
    // Never settled while this page looked.
    expect(await end('cancelled')).toBe('The job was cancelled. The charge isn’t settled yet.')
  })

  it('waits until a job that ended is settled before it says what it cost', async () => {
    let reads = 0
    stubFetch(() => json(job('cancelled', { charge: (reads += 1) < 3 ? null : 0.05 })))
    expect(await followVideoJob(JOB, { signal: new AbortController().signal, ...fast }).catch((e) => e)).toMatchObject({ message: 'The job was cancelled. You were charged $0.05.' })
  })

  it('stops waiting without touching the job, and gets its video later', async () => {
    const controller = new AbortController()
    const calls = stubFetch((url) => (url.endsWith('/media/generate')
      ? json({ job: { id: JOB, status: 'running', model: 'v', kind: 'video' } })
      : json(job('running'))))
    const pending = runVideoJob({ model: 'v', prompt: 'p', signal: controller.signal, pollMs: 50, firstPollMs: 50 })
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0))
    controller.abort()
    expect((await pending.catch((e) => e)).name).toBe('AbortError')
    expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(false)

    const later = stubFetch((url) => (url.endsWith('/artifacts/0')
      ? new Response(new Uint8Array([9]), { headers: { 'Content-Type': 'video/mp4' } })
      : json(job('succeeded', { charge: 0.25, artifacts: [{ index: 0, content_type: 'video/mp4', expires_at: '2027-01-02T03:04:05Z' }] }))))
    const finished: unknown[] = []
    const resumed = await runVideoJob({ model: 'v', prompt: 'p', resumeJobId: JOB, signal: new AbortController().signal, onFinished: (file) => finished.push(file), ...fast })
    expect([...resumed.bytes]).toEqual([9])
    expect(resumed.charge).toBe(0.25)
    expect(finished).toEqual([{ index: 0, expiresAt: '2027-01-02T03:04:05Z' }])
    expect(later.some((c) => c.url.endsWith('/media/generate'))).toBe(false)
  })

  it('never aborts the request that starts a job, and sends its id, sound and picture', async () => {
    const controller = new AbortController()
    const calls = stubFetch((url, init) => {
      expect(init?.signal).toBeUndefined()
      controller.abort()
      return json({ job: { id: JOB, status: 'submitted', model: 'v', kind: 'video' } })
    })
    const updates: VideoJobUpdate[] = []
    const error = await runVideoJob({ model: 'v', prompt: 'p', sound: false, first_frame: 'data:image/png;base64,AA==', requestId: 'req-1', signal: controller.signal, onUpdate: (u) => updates.push(u), ...fast }).catch((e) => e)
    expect(calls[0].body).toMatchObject({ request_id: 'req-1', sound: false, first_frame: 'data:image/png;base64,AA==' })
    expect(error.name).toBe('AbortError')
    // Its id came back all the same.
    expect(updates).toEqual([{ jobId: JOB, phase: 'queued' }])
  })

  it('looks for the charge again when the job isn’t settled yet', async () => {
    let reads = 0
    stubFetch((url) => {
      if (url.endsWith('/artifacts/0')) return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } })
      reads += 1
      return json(job('succeeded', { charge: reads < 3 ? null : 0.11, artifacts: [{ index: 0, content_type: 'video/mp4' }] }))
    })
    expect((await runVideoJob({ model: 'v', prompt: 'p', resumeJobId: JOB, signal: new AbortController().signal, ...fast })).charge).toBe(0.11)
  })

  it('says that a video has expired, and refuses one that was cut off', async () => {
    const run = () => runVideoJob({ model: 'v', prompt: 'p', resumeJobId: JOB, signal: new AbortController().signal, ...fast }).catch((e) => e)
    stubFetch(() => json(job('succeeded', { charge: 0.25, artifacts: [{ index: 0, content_type: 'video/mp4', available: false, expires_at: '2026-01-02T03:04:05Z' }] })))
    expect((await run()).message).toMatch(/^The video was made and charged, but it has expired: it could be downloaded until Jan 2, .+\. Making it again is charged again\.$/)
    expect(videoExpired(job('succeeded', { charge: 0 }), null)).toBe('The video was made, but it has expired. Making it again starts a new job.')
    const file = (response: () => Response) => stubFetch((url) => (url.endsWith('/artifacts/0') ? response() : json(job('succeeded', { artifacts: [{ index: 0, content_type: 'video/mp4' }] }))))
    file(() => json({ detail: 'The result expired.' }, 410))
    expect(await run()).toMatchObject({ message: 'The video was made and charged, but it has expired. Making it again is charged again.', jobId: undefined })
    file(() => new Response(new Uint8Array(10), { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '11' } }))
    // Still there: the job's id comes back for another try.
    expect(await run()).toMatchObject({ jobId: JOB })
    // Nobody stated the length of the download, but the job knows it.
    stubFetch((url) => (url.endsWith('/artifacts/0') ? new Response(new Uint8Array(10), { headers: { 'Content-Type': 'video/mp4' } }) : json(job('succeeded', { charge: 0.25, artifacts: [{ index: 0, content_type: 'video/mp4', size_bytes: 11 }] }))))
    expect(await run()).toMatchObject({ jobId: JOB })
  })

  it('keeps the job’s id whatever the status route refuses', async () => {
    stubFetch(() => json({ detail: 'x' }, 500))
    expect(await followVideoJob(JOB, { signal: new AbortController().signal, ...fast }).catch((e) => e)).toMatchObject({ jobId: JOB })
    stubFetch(() => json({ detail: 'x' }, 404))
    expect(await followVideoJob(JOB, { signal: new AbortController().signal, ...fast }).catch((e) => e)).toMatchObject({ jobId: JOB, status: 404 })
  })

  it('refuses a result that is not a video', async () => {
    stubFetch((url) => {
      if (url.endsWith('/media/generate')) return json({ job: { id: JOB, status: 'submitted', model: 'v', kind: 'video' } })
      if (url.endsWith('/artifacts/0')) return new Response('<html>', { headers: { 'Content-Type': 'text/html' } })
      return json(job('succeeded', { artifacts: [{ index: 0 }] }))
    })
    const error = await runVideoJob({ model: 'v', prompt: 'p', signal: new AbortController().signal, ...fast }).catch((e) => e)
    expect(error.message).toMatch(/isn’t a video/)
  })
})

describe('media models', () => {
  const catalog = {
    models: [
      {
        id: 'example/video-model', name: 'Example video', kind: 'video', durations: [4, 5, 6],
        default_duration: 5, resolutions: ['480p', '720p'], default_resolution: '720p', aspect_ratios: ['16:9', '9:16'],
        pricing: { unit: 'second', usd: 0.05, by_resolution: { '480p': 0.03, '720p': 0.05, bogus: 'x' } },
      },
      { id: 'example/image-model', name: 'Example image', kind: 'image', pricing: { unit: 'image', usd: 0.03 } },
      { id: 'broken', kind: 'audio' },
      { id: 'example/other-unit', kind: 'video', pricing: { unit: 'frame', usd: 0.01 } },
    ],
    defaults: { video: 'example/video-model', image: 'example/image-model' },
  }

  it('parses the catalog and drops a kind or a price unit it does not know', async () => {
    stubFetch(() => json(catalog))
    const { models, defaults } = await getMediaModels()
    expect(models.map((m) => m.id)).toEqual(['example/video-model', 'example/image-model'])
    expect(models[0].pricing).toEqual({ unit: 'second', usd: 0.05, by_resolution: { '480p': 0.03, '720p': 0.05 } })
    expect(models[0]).toMatchObject({ sound: false, first_frame: false })
    expect(defaults.video).toBe('example/video-model')
    expect(findMediaModel('example/image-model')?.kind).toBe('image')
  })

  it('sends a media image model through the media route', async () => {
    stubFetch(() => json(catalog))
    await getMediaModels()
    const calls = stubFetch(() => json({ image: { b64: 'AAAA', mime: 'image/png', width: 8, height: 8, model: 'example/image-model' } }))
    const result = await generateImage({ model: 'example/image-model', prompt: 'a lighthouse' })
    expect(calls[0].url).toMatch(/\/media\/generate$/)
    expect(calls[0].body).toMatchObject({ model: 'example/image-model', prompt: 'a lighthouse' })
    expect(result).toEqual({ b64: 'AAAA', mime: 'image/png', model: 'example/image-model', width: 8, height: 8 })
  })
})

describe('media prices and labels', () => {
  it('shows the price rule times the length, to the hundredth of a cent', () => {
    const exact = { unit: 'second', usd: 0.12, by_resolution: { '480p': 0.03, '720p': 0.05, '1080p': 0.12 } }
    const upTo = { unit: 'second', usd: 0.1875, by_resolution: { '480p': 0.0425, '720p': 0.0925, '1080p': 0.1875 }, up_to: true }
    expect(describeMediaPrice(exact, { duration: 5, resolution: '720p' })).toBe('5 seconds at $0.05 per second: $0.25')
    expect(describeMediaPrice(exact, { duration: 40, resolution: '1080p' })).toBe('40 seconds at $0.12 per second: $4.80')
    expect(describeMediaPrice(upTo, { duration: 5, resolution: '720p' })).toBe('5 seconds at up to $0.0925 per second: up to $0.4625')
    expect(describeMediaPrice(upTo, { duration: 11, resolution: '720p' })).toBe('11 seconds at up to $0.0925 per second: up to $1.0175')
    expect(describeMediaPrice(exact)).toBe('$0.12 per second')
    for (const pricing of [exact, upTo]) for (const [resolution, rate] of Object.entries(pricing.by_resolution)) for (let duration = 1; duration <= 60; duration += 1) {
      const shown = describeMediaPrice(pricing, { duration, resolution })!
      expect(Number(/\$([\d.]+)$/.exec(shown)![1])).toBe(Number((rate * duration).toFixed(4)))
    }
    expect(describeMediaPrice({ unit: 'image', usd: 0.045 })).toBe('$0.045 per image')
    expect(describeMediaPrice(null)).toBeNull()
    expect(formatUsd(1.2)).toBe('$1.20')
    expect(formatUsd(0.0925)).toBe('$0.0925')
    expect(formatUsd(0.5)).toBe('$0.50')
    expect(formatUsd(0.0042)).toBe('$0.0042')
  })

  it('knows which lengths can become larger than a chat stores', () => {
    expect(videoBytes({ duration: 19, resolution: '1080p' })).toBeLessThan(MAX_VIDEO_BYTES)
    expect(videoBytes({ duration: 20, resolution: '1080p' })).toBeGreaterThan(MAX_VIDEO_BYTES)
    expect(videoBytes({ duration: 30, resolution: '720p' })).toBeLessThan(MAX_VIDEO_BYTES)
  })

  it('says when a video may not fit in the account’s storage', () => {
    const limit = 2 * 1024 ** 3
    expect(mayNotFit({ used: 0, limit }, { duration: 30, resolution: '1080p' })).toBe(false)
    expect(mayNotFit({ used: limit - 100_000_000, limit }, { duration: 10, resolution: '1080p' })).toBe(true)
    expect(mayNotFit({ used: limit - 100_000_000, limit }, { duration: 9, resolution: '1080p' })).toBe(false)
    expect(mayNotFit({ used: limit - 100_000_000, limit }, { duration: 5, resolution: '480p' })).toBe(false)
    expect(mayNotFit(null, { duration: 30, resolution: '1080p' })).toBe(false)
  })

  it('says that media models are Non-TEE and not end-to-end encrypted', () => {
    expect(MEDIA_TRUST_NOTE).toBe('Non-TEE. Not end-to-end encrypted.')
  })
})

describe('the running jobs', () => {
  it('keeps each run apart', async () => {
    const { useMediaJobStore } = await import('./stores/mediaJobStore')
    const store = useMediaJobStore.getState()
    const a = new AbortController()
    store.start({ runId: 'a', requestId: 'ra', chatId: 'c1', model: 'm', phase: 'starting', startedAt: 1, controller: a })
    store.start({ runId: 'b', requestId: 'rb', chatId: 'c2', model: 'm', phase: 'starting', startedAt: 2, controller: new AbortController() })
    useMediaJobStore.getState().update('a', { phase: 'generating', jobId: 'j1' })
    expect(useMediaJobStore.getState().jobs.b.phase).toBe('starting')
    useMediaJobStore.getState().finish('a')
    expect(Object.keys(useMediaJobStore.getState().jobs)).toEqual(['b'])
    useMediaJobStore.getState().finish('b')
  })
})
