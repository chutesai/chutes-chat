import { afterEach, describe, expect, it, vi } from 'vitest'
import { signOut } from './api'
import { chatsWithVideos, clearVideoJobs, forgetVideoJob, holdVideoJob, keepVideoJob, pendingVideoJobs, updateVideoJob, type PendingVideoJob } from './pending-video-jobs'

const entry = (patch: Partial<PendingVideoJob> = {}): PendingVideoJob => ({
  requestId: 'r1', chatId: 'c1', parentId: 'u1', model: 'example/video-model', video: { duration: 5, resolution: '720p' }, startedAt: Date.now(), ...patch,
})

afterEach(() => {
  clearVideoJobs()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('pending video jobs', () => {
  it('keeps a job for its account and chat only, until its video is stored', () => {
    keepVideoJob('alice', entry())
    updateVideoJob('alice', 'r1', { jobId: 'j1', saving: true })
    expect(pendingVideoJobs('alice', 'c1')).toEqual([entry({ jobId: 'j1', saving: true, startedAt: expect.any(Number) as unknown as number })])
    expect(pendingVideoJobs('alice', 'c2')).toEqual([])
    expect(pendingVideoJobs('bob', 'c1')).toEqual([])
    updateVideoJob('bob', 'r1', { jobId: 'other' })
    forgetVideoJob('bob', 'r1')
    expect(pendingVideoJobs('alice', 'c1')[0].jobId).toBe('j1')
    forgetVideoJob('alice', 'r1')
    expect(pendingVideoJobs('alice', 'c1')).toEqual([])
    expect(localStorage.length).toBe(0)
  })

  it('names the chats with a video to come, for its account and while it can be downloaded', () => {
    keepVideoJob('user-1', entry())
    keepVideoJob('user-1', entry({ requestId: 'r2', chatId: 'c2', startedAt: Date.now() - 25 * 60 * 60_000 }))
    expect([...chatsWithVideos('user-1')]).toEqual(['c1'])
    expect(chatsWithVideos('user-2').size).toBe(0)
  })

  it('writes nothing of an incognito chat to this browser’s storage', () => {
    keepVideoJob('alice', entry({ chatId: 'incognito-1' }))
    updateVideoJob('alice', 'r1', { jobId: 'j1' })
    expect(localStorage.length).toBe(0)
    expect(pendingVideoJobs('alice', 'incognito-1')[0].jobId).toBe('j1')
  })

  it('drops entries that are broken or a week old', () => {
    keepVideoJob('alice', entry({ startedAt: Date.now() - 8 * 24 * 60 * 60_000 }))
    expect(pendingVideoJobs('alice', 'c1')).toEqual([])
    localStorage.setItem('chutes_chat_video_jobs:alice', '[{"requestId":1},null,"x"]')
    expect(pendingVideoJobs('alice', 'c1')).toEqual([])
    localStorage.setItem('chutes_chat_video_jobs:alice', '{not json')
    expect(pendingVideoJobs('alice', 'c1')).toEqual([])
  })

  it('is gone after a sign-out, for every account', async () => {
    keepVideoJob('alice', entry())
    keepVideoJob('bob', entry({ requestId: 'r2' }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    await signOut()
    expect(Object.keys(localStorage).filter((key) => key.startsWith('chutes_chat_video_jobs'))).toEqual([])
  })

  it('lets one tab at a time follow a job', async () => {
    const held = new Set<string>()
    vi.stubGlobal('navigator', {
      locks: {
        request: async (name: string, _options: unknown, run: (lock: object | null) => Promise<void> | undefined) => {
          if (held.has(name)) return run(null)
          held.add(name)
          try { await run({}) } finally { held.delete(name) }
        },
      },
    })
    const release = await holdVideoJob('r1')
    expect(release).toBeTypeOf('function')
    expect(await holdVideoJob('r1')).toBeNull()
    expect(await holdVideoJob('r2')).toBeTypeOf('function')
    release!()
    expect(await holdVideoJob('r1')).toBeTypeOf('function')
  })
})
