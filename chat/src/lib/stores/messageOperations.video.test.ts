import { createElement } from 'react'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    ApiError: actual.ApiError,
    ArtifactTooLargeError: actual.ArtifactTooLargeError,
    mediaArtifactUrl: actual.mediaArtifactUrl,
    storeMessage: vi.fn(),
    generateMedia: vi.fn(),
    getMediaJob: vi.fn(),
    cancelMediaJob: vi.fn(async () => true),
    fetchMediaArtifact: vi.fn(),
    deleteFile: vi.fn(async () => {}),
  }
})
vi.mock('@/lib/file-upload', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/file-upload')>()), uploadEncryptedFile: vi.fn() }))
vi.mock('@/lib/media', () => ({ inspectImage: vi.fn(), imageDataUrlForModel: vi.fn() }))

import { MediaJobNotice } from '@/components/chat/media-job-notice'
import * as api from '@/lib/api'
import { clearAttachmentContent, rememberAttachmentContent } from '@/lib/attachments'
import { EncryptionService } from '@/lib/encryption'
import { uploadEncryptedFile } from '@/lib/file-upload'
import { chatsWithVideos, clearVideoJobs, keepVideoJob, pendingVideoJobs, videoHints } from '@/lib/pending-video-jobs'
import type { Message } from '@/lib/types'
import { useImageGenerationStore } from './imageGenerationStore'
import { useMediaJobStore } from './mediaJobStore'
import { useMessageGraphStore } from './messageGraphStore'
import { generateImageMessage, initMessageOperations, rerollMessage, resetMessageOperationsState, resumeVideoJobs, retryImageGeneration, stopVideoJob } from './messageOperations'

const CHAT = 'chat-video'
const JOB = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'
const MODEL = 'example/video-model'
const video = { duration: 5, resolution: '720p', aspect_ratio: '16:9', sound: true }
const expires = new Date(Date.now() + 20 * 3600_000).toISOString()

const view = (status: string, extra: Partial<api.MediaJob> = {}): api.MediaJob => ({
  id: JOB, status, done: false, error: null, charge: status === 'succeeded' ? 0.25 : status === 'running' ? null : 0,
  artifacts: status === 'succeeded' ? [{ index: 0, content_type: 'video/mp4', kind: 'video', available: true, expires_at: expires }] : [], ...extra,
})
/** The job's status answers, in turn; the last one stays. */
function views(...list: api.MediaJob[]) {
  vi.mocked(api.getMediaJob).mockImplementation(async () => (list.length > 1 ? list.shift()! : list[0]))
}
const prompt: Message = { id: 'u1', chatId: CHAT, content: 'a paper boat', sender: 'user', timestamp: '2026-01-01T00:00:00.000Z' }

const showConfirm = vi.fn(async (_message: string) => true)

function setup(messages: Message[] = [], chatId = CHAT) {
  initMessageOperations({
    getCredentials: () => ({ userId: 'user-1' }),
    getModel: () => 'text-model',
    getModelParams: () => ({}),
    getAdjustedParams: () => new Set(),
    getReasoningEnabled: () => false,
    getStripReasoningFromHistory: () => true,
    showAlert: vi.fn(),
    showConfirm,
    showChoice: vi.fn(async () => null),
  })
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: chatId, title: 'Chat', system_prompt: null })
  store.loadChat(chatId, messages, messages.at(-1)?.id ?? null)
}
const kept = (chatId = CHAT) => pendingVideoJobs('user-1', chatId)
const failure = () => useImageGenerationStore.getState().failure
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const replies = () => vi.mocked(api.storeMessage).mock.calls.map(([args]) => args).filter((args) => args.sender === 'assistant')
const payload = (args: { encryptedContent: string }) => JSON.parse(args.encryptedContent)

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  resetMessageOperationsState()
  clearAttachmentContent()
  clearVideoJobs()
  localStorage.clear()
  useMessageGraphStore.getState().reset()
  useImageGenerationStore.getState().reset()
  useMediaJobStore.setState({ jobs: {} })
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({ encryptedContent: content, iv: 'iv', salt: '', enc_version: 3 }))
  vi.mocked(api.storeMessage).mockImplementation(async (args) => ({ id: args.client_id!, status: 'stored', has_siblings: false, is_fork: false }))
  vi.mocked(api.generateMedia).mockResolvedValue({ job: { id: JOB, status: 'submitted', model: MODEL, kind: 'video' } })
  vi.mocked(api.fetchMediaArtifact).mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), mime: 'video/mp4' })
  vi.mocked(uploadEncryptedFile).mockResolvedValue({ file_id: 'v1', metadata: { name: 'video.mp4', mime: 'video/mp4', size: 3, kind: 'video' } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('video mode', () => {
  it('stores the video as the reply with its settings and real charge, and forgets the job', async () => {
    setup()
    views(view('running'), view('succeeded'))
    const run = generateImageMessage({ prompt: 'a paper boat', model: MODEL, video })
    await tick(100)
    // Kept from the moment it was asked for, without the prompt.
    expect(kept()).toMatchObject([{ jobId: JOB, chatId: CHAT, model: MODEL, video }])
    expect(JSON.stringify(localStorage)).not.toContain('paper boat')
    await tick(20_000)
    await run
    expect(vi.mocked(api.generateMedia).mock.calls[0][0]).toMatchObject({ model: MODEL, prompt: 'a paper boat', ...video, request_id: expect.any(String) })
    expect(vi.mocked(uploadEncryptedFile).mock.calls[0][0]).toMatchObject({ purpose: 'generated', metadata: { kind: 'video' } })
    expect(payload(replies()[0]).images).toEqual([{ file_id: 'v1', prompt: 'a paper boat', model: MODEL, mime: 'video/mp4', ...video, charge: 0.25, size: 3 }])
    expect(kept()).toEqual([])
    expect(failure()).toBeNull()
  })

  it('starts from the attached picture', async () => {
    setup()
    views(view('succeeded'))
    rememberAttachmentContent('photo-1', { dataUrl: 'data:image/png;base64,UEhPVE8=' })
    const run = generateImageMessage({ prompt: 'it sails away', model: MODEL, video, attachments: [{ file_id: 'photo-1', name: 'a.png', mime: 'image/png', size: 5, kind: 'image' }] })
    await tick(20_000)
    await run
    expect(vi.mocked(api.generateMedia).mock.calls[0][0].first_frame).toBe('data:image/png;base64,UEhPVE8=')
  })

  it('starts one job for two sends', async () => {
    setup()
    views(view('succeeded'))
    const first = generateImageMessage({ prompt: 'x', model: MODEL, video })
    const second = await generateImageMessage({ prompt: 'x', model: MODEL, video })
    expect(second).toEqual({ sent: false })
    await tick(20_000)
    await first
    expect(api.generateMedia).toHaveBeenCalledTimes(1)
  })

  it('a refused request shows why, keeps no job and shows no charge', async () => {
    setup()
    vi.mocked(api.generateMedia).mockRejectedValue(new api.ApiError('Several of your videos are still being made. Wait until one is done.', 429))
    await generateImageMessage({ prompt: 'x', model: MODEL, video })
    expect(failure()).toMatchObject({ message: 'Several of your videos are still being made. Wait until one is done.' })
    expect(failure()).not.toHaveProperty('jobId')
    expect(failure()).not.toHaveProperty('requestId')
    expect(kept()).toEqual([])
    expect(replies()).toEqual([])
  })

  it('a lost answer is asked again with the same request id', async () => {
    setup()
    views(view('succeeded'))
    vi.mocked(api.generateMedia).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await generateImageMessage({ prompt: 'x', model: MODEL, video })
    expect(failure()?.message).toMatch(/^The answer to this request was lost\./)
    expect(kept()).toHaveLength(1)
    const again = retryImageGeneration()
    await tick(20_000)
    expect(await again).toBe(true)
    const [first, second] = vi.mocked(api.generateMedia).mock.calls.map(([args]) => args.request_id)
    expect(second).toBe(first)
    expect(kept()).toEqual([])
  })
})

/** Open another chat and come back, as the app does. */
function leaveAndReturn(parentId: string) {
  const store = useMessageGraphStore.getState()
  store.reset({ keepInFlightStream: true })
  useMessageGraphStore.getState().setCurrentChat({ id: 'other', title: 'Other', system_prompt: null })
  useMessageGraphStore.getState().loadChat('other', [], null)
  useMessageGraphStore.getState().reset({ keepInFlightStream: true })
  useMessageGraphStore.getState().setCurrentChat({ id: CHAT, title: 'Chat', system_prompt: null })
  useMessageGraphStore.getState().loadChat(CHAT, [{ ...prompt, id: parentId }], parentId)
}

describe('a paid video is never lost', () => {
  it('shows the video in a chat that was left and opened again', async () => {
    setup()
    views(view('running'))
    const run = generateImageMessage({ prompt: 'a paper boat', model: MODEL, video })
    await tick(100)
    const [parentId] = [...useMessageGraphStore.getState().nodes.keys()]
    leaveAndReturn(parentId)
    await resumeVideoJobs(CHAT)
    views(view('succeeded'))
    await tick(20_000)
    await run
    expect(replies()).toHaveLength(1)
    const { nodes, activeLeafId } = useMessageGraphStore.getState()
    expect(nodes.get(activeLeafId!)?.message.images?.[0]).toMatchObject({ file_id: 'v1' })
    expect(kept()).toEqual([])
  })

  it('offers it, keeps its file and switches nothing when the conversation went on there', async () => {
    setup()
    views(view('running'))
    const run = generateImageMessage({ prompt: 'a paper boat', model: MODEL, video })
    await tick(100)
    const [parentId] = [...useMessageGraphStore.getState().nodes.keys()]
    leaveAndReturn(parentId)
    const store = useMessageGraphStore.getState()
    store.addNode({ id: 'u2', chatId: CHAT, content: 'something else', sender: 'user', timestamp: '2026-01-01T00:01:00.000Z', parent_message_id: parentId }, parentId, 'stored')
    store.setActiveLeaf('u2')
    views(view('succeeded'))
    await tick(20_000)
    await run
    expect(replies()).toEqual([])
    expect(api.deleteFile).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().activeLeafId).toBe('u2')
    expect(failure()).toMatchObject({ info: true, action: 'Show video', jobId: JOB, message: 'The video you asked for here is ready.' })
    expect(kept()).toMatchObject([{ jobId: JOB, file: { file_id: 'v1' } }])
    // The click needs neither the job nor another upload.
    const shown = retryImageGeneration()
    await tick(1_000)
    expect(await shown).toBe(true)
    expect(api.fetchMediaArtifact).toHaveBeenCalledTimes(1)
    expect(uploadEncryptedFile).toHaveBeenCalledTimes(1)
    expect(payload(replies()[0]).images[0]).toEqual({ file_id: 'v1', prompt: 'a paper boat', model: MODEL, mime: 'video/mp4', ...video, charge: 0.25, size: 3 })
    expect(kept()).toEqual([])
  })

  it.each([false, true])('stores a video beside the conversation when its chat is closed (another version: %s)', async (again) => {
    setup(again ? [prompt, { ...prompt, id: 'a1', sender: 'assistant', content: '', parent_message_id: 'u1', model: MODEL, images: [{ file_id: 'v0', prompt: 'x', model: MODEL, mime: 'video/mp4', ...video }] }] : [])
    views(view('running'))
    const run = again ? rerollMessage('a1') : generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(1_000)
    useMessageGraphStore.getState().reset({ keepInFlightStream: true })
    useMessageGraphStore.getState().setCurrentChat({ id: 'other', title: 'Other', system_prompt: null })
    useMessageGraphStore.getState().loadChat('other', [], null)
    views(view('succeeded'))
    await tick(20_000)
    await run
    expect(replies()).toHaveLength(1)
    // The server then leaves the chat's visible end where it is.
    expect(replies()[0]).toMatchObject({ chatId: CHAT, is_reroll: true, activate_reroll: false })
    expect(kept()).toEqual([])
  })

  it('says when this browser can’t remember the job, and follows it as long as the page lives', async () => {
    setup()
    views(view('running'))
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(4_000)
    expect(Object.values(useMediaJobStore.getState().jobs)).toMatchObject([{ unkept: true }])
    expect(kept()).toMatchObject([{ jobId: JOB }])
    views(view('succeeded'))
    await tick(20_000)
    await run
    full.mockRestore()
    expect(replies()).toHaveLength(1)
    expect(kept()).toEqual([])
  })

  it('does not forget the first job when its message was edited and the request no longer fits', async () => {
    keepVideoJob('user-1', { requestId: 'r1', chatId: CHAT, parentId: 'u1', model: MODEL, video, startedAt: Date.now() })
    setup([{ ...prompt, content: 'another text' }])
    await resumeVideoJobs(CHAT)
    const earlier = 'An earlier request for this video may still be running, and it may be charged.'
    vi.mocked(api.generateMedia).mockRejectedValue(new api.ApiError(earlier, 409))
    await retryImageGeneration()
    expect(failure()).toMatchObject({ requestId: 'r1', message: earlier })
    await retryImageGeneration()
    expect(vi.mocked(api.generateMedia).mock.calls.map(([args]) => args.request_id)).toEqual(['r1', 'r1'])
    expect(kept()).toHaveLength(1)
  })

  it('keeps the uploaded file while its message can’t be written', async () => {
    setup()
    views(view('succeeded'))
    vi.mocked(api.storeMessage).mockImplementation(async (args) => {
      if (args.sender === 'assistant') throw new api.ApiError('Unavailable', 503)
      return { id: args.client_id!, status: 'stored', has_siblings: false, is_fork: false }
    })
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(60_000)
    await run
    expect(api.deleteFile).not.toHaveBeenCalled()
    expect(kept()).toMatchObject([{ jobId: JOB, file: { file_id: 'v1' } }])
    expect(failure()).toMatchObject({ action: 'Try again', jobId: JOB, download: { name: 'video.mp4' } })
    vi.mocked(api.storeMessage).mockImplementation(async (args) => ({ id: args.client_id!, status: 'stored', has_siblings: false, is_fork: false }))
    const again = retryImageGeneration()
    await tick(1_000)
    expect(await again).toBe(true)
    expect(uploadEncryptedFile).toHaveBeenCalledTimes(1)
    expect(kept()).toEqual([])
  })

  it('goes on after a refused sign-in while the job is read', async () => {
    setup()
    views(view('running'))
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(4_000)
    vi.mocked(api.getMediaJob).mockRejectedValueOnce(new api.ApiError('Chutes didn’t accept your account.', 402)).mockRejectedValueOnce(new api.ApiError('Job not found.', 404))
    views(view('succeeded'))
    await tick(30_000)
    await run
    expect(replies()).toHaveLength(1)
    expect(failure()).toBeNull()
  })

  it.each([402, 404])('keeps the job when every read answers %i, and Retry asks for that job', async (status) => {
    setup()
    vi.mocked(api.getMediaJob).mockRejectedValue(new api.ApiError('No.', status))
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(60_000)
    await run
    expect(kept()).toMatchObject([{ jobId: JOB }])
    expect(failure()).toMatchObject({ jobId: JOB, message: 'The job’s status couldn’t be read. The video may still be made; try again to look for it.' })
    views(view('succeeded'))
    const again = retryImageGeneration()
    await tick(20_000)
    expect(await again).toBe(true)
    expect(api.generateMedia).toHaveBeenCalledTimes(1)
  })

  it('starts a new job when the one of a lost answer has failed since', async () => {
    setup()
    vi.mocked(api.generateMedia).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(1_000)
    await run
    expect(failure()).toMatchObject({ requestId: expect.any(String) })
    vi.mocked(api.generateMedia).mockResolvedValueOnce({ job: { id: JOB, status: 'failed', model: MODEL, kind: 'video' } })
    views(view('succeeded'))
    const again = retryImageGeneration()
    await tick(20_000)
    expect(await again).toBe(true)
    const ids = vi.mocked(api.generateMedia).mock.calls.map(([args]) => args.request_id)
    expect(ids).toHaveLength(3)
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).not.toBe(ids[0])
    expect(replies()).toHaveLength(1)
    expect(kept()).toEqual([])
  })

  it('asks with the price before it makes another version', async () => {
    const reply = (id: string): Message => ({ ...prompt, id, sender: 'assistant', content: '', parent_message_id: 'u1', model: MODEL, images: [{ file_id: 'v0', prompt: 'a paper boat', model: MODEL, mime: 'video/mp4', ...video }] })
    const { usePreferencesStore } = await import('./preferencesStore')
    usePreferencesStore.getState().set({ mediaModels: [{ id: MODEL, kind: 'video', pricing: { unit: 'second', usd: 0.05 } }] })
    setup([prompt, reply('a1')])
    views(view('succeeded'))
    showConfirm.mockResolvedValueOnce(false)
    await rerollMessage('a1')
    expect(showConfirm.mock.calls[0][0]).toBe('This makes a new video and charges it to your Chutes balance. 5 seconds at $0.05 per second: $0.25.')
    expect(api.generateMedia).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
    const run = rerollMessage('a1')
    await tick(20_000)
    await run
    expect(api.generateMedia).toHaveBeenCalledTimes(1)
    usePreferencesStore.getState().set({ mediaModels: [] })
  })
})

describe('stopping a video', () => {
  async function stopped() {
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(100)
    const [live] = Object.values(useMediaJobStore.getState().jobs)
    const stop = stopVideoJob(live.runId)
    await tick(200)
    await run
    return stop
  }

  it('frees the composer, follows the job and shows the video that was finished anyway', async () => {
    setup()
    views(view('running'))
    const stop = stopped()
    await tick(1_000)
    expect(api.cancelMediaJob).toHaveBeenCalledWith(JOB)
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
    expect(Object.values(useMediaJobStore.getState().jobs)).toMatchObject([{ jobId: JOB, stopping: true }])
    expect(kept()).toMatchObject([{ stopping: true }])
    views(view('succeeded'))
    await tick(20_000)
    await stop
    expect(payload(replies()[0]).images[0]).toMatchObject({ file_id: 'v1', charge: 0.25 })
    expect(failure()).toMatchObject({ info: true, message: 'The video was finished and charged anyway.' })
    expect(kept()).toEqual([])
    expect(useMediaJobStore.getState().jobs).toEqual({})
  })

  it('says how a job that was stopped really ended', async () => {
    setup()
    views(view('running'), view('cancelled'))
    const stop = stopped()
    await tick(20_000)
    await stop
    expect(failure()).toMatchObject({ info: true, message: 'The job was cancelled. You weren’t charged.' })
    expect(replies()).toEqual([])
    expect(kept()).toEqual([])
  })

  it('waits for a click when the conversation went on meanwhile', async () => {
    setup()
    views(view('running'))
    const stop = stopped()
    await tick(1_000)
    const store = useMessageGraphStore.getState()
    const [parentId] = [...store.nodes.keys()]
    store.addNode({ id: 'u2', chatId: CHAT, content: 'something else', sender: 'user', timestamp: '2026-01-01T00:01:00.000Z', parent_message_id: parentId }, parentId, 'stored')
    views(view('succeeded'))
    await tick(20_000)
    await stop
    expect(replies()).toEqual([])
    expect(failure()).toMatchObject({ info: true, action: 'Show video', jobId: JOB })
    expect(kept()).toHaveLength(1)
    expect(videoHints('user-1', new Set()).get(CHAT)).toBe('ready')
  })
})

describe('a video that isn’t in its chat yet', () => {
  const entry = (patch = {}) => keepVideoJob('user-1', { requestId: 'r1', jobId: JOB, chatId: CHAT, parentId: 'u1', model: MODEL, video, startedAt: Date.now(), ...patch })

  it('is picked up after a reload, from the job', async () => {
    entry()
    setup([prompt])
    views(view('running'), view('succeeded'))
    const resumed = resumeVideoJobs(CHAT)
    await tick(20_000)
    await resumed
    expect(api.generateMedia).not.toHaveBeenCalled()
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({ parent_message_id: 'u1', is_reroll: false })
    expect(payload(replies()[0]).images[0]).toMatchObject({ prompt: 'a paper boat', charge: 0.25 })
    expect(kept()).toEqual([])
  })

  it('offers its download and another try when it can’t be saved, and stays kept', async () => {
    setup()
    views(view('succeeded'))
    vi.mocked(uploadEncryptedFile).mockRejectedValueOnce(new api.ApiError('Your file storage is full (2 GB). Delete files in the library to make room.', 413))
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(20_000)
    await run
    expect(failure()).toMatchObject({ jobId: JOB, action: 'Try again', download: { url: `/api/chat/media/jobs/${JOB}/artifacts/0`, name: 'video.mp4' } })
    expect(failure()!.message).toMatch(/^The video couldn’t be saved here\. Your file storage is full \(2 GB\)\. .* Download it until \w+ \d+, .+\.$/)
    expect(kept()).toMatchObject([{ jobId: JOB, saving: true }])
    const again = retryImageGeneration()
    await tick(20_000)
    expect(await again).toBe(true)
    expect(api.generateMedia).toHaveBeenCalledTimes(1)
    expect(kept()).toEqual([])
  })

  it('is offered as a download on a phone when it is large, and saved there only on a click', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
    setup()
    views(view('succeeded'))
    vi.mocked(api.fetchMediaArtifact).mockImplementation(async (_id, _index, _signal, maxBytes = Infinity) => {
      if (138 * 1024 * 1024 > maxBytes) throw new api.ArtifactTooLargeError(138 * 1024 * 1024)
      return { bytes: new Uint8Array(3), mime: 'video/mp4' }
    })
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(20_000)
    await run
    expect(uploadEncryptedFile).not.toHaveBeenCalled()
    expect(failure()!.message).toMatch(/^This video has 138 MB, which may be too much for this phone to save here\. Download it until .+, or try to save it here\.$/)
    expect(failure()).toMatchObject({ action: 'Save here', download: { name: 'video.mp4' }, jobId: JOB })
    const saved = retryImageGeneration()
    await tick(20_000)
    expect(await saved).toBe(true)
    expect(api.generateMedia).toHaveBeenCalledTimes(1)
    agent.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)')
    const desktop = generateImageMessage({ prompt: 'y', model: MODEL, video })
    await tick(20_000)
    await desktop
    expect(vi.mocked(api.fetchMediaArtifact).mock.calls.at(-1)![3]).toBe(200 * 1024 * 1024)
  })

  it('is offered as a download right away when it is larger than a chat stores, and again until it expires', async () => {
    setup()
    views(view('succeeded'))
    vi.mocked(api.fetchMediaArtifact).mockImplementation(async (_id, _index, _signal, maxBytes = Infinity) => {
      const size = 320 * 1024 * 1024
      if (size > maxBytes) throw new api.ArtifactTooLargeError(size)
      return { bytes: new Uint8Array(3), mime: 'video/mp4' }
    })
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(20_000)
    await run
    const offer = () => expect(failure()).toMatchObject({
      info: true, download: { url: `/api/chat/media/jobs/${JOB}/artifacts/0`, name: 'video.mp4' },
      message: expect.stringMatching(/^This video has 320 MB, more than the 200 MB a chat stores\. Download it until \w+ \d+, .+\.$/),
    })
    offer()
    expect(failure()).not.toHaveProperty('action')
    expect(uploadEncryptedFile).not.toHaveBeenCalled()
    expect(kept()).toMatchObject([{ jobId: JOB, tooLarge: 320 * 1024 * 1024 }])
    // The list of chats says so, and signing out would lose sight of it.
    expect(videoHints('user-1', new Set()).get(CHAT)).toBe('ready')
    expect(chatsWithVideos('user-1').size).toBe(1)
    useImageGenerationStore.getState().reset()
    await resumeVideoJobs(CHAT)
    offer()
    expect(api.fetchMediaArtifact).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 24 * 3600_000)
    useImageGenerationStore.getState().reset()
    await resumeVideoJobs(CHAT)
    expect(failure()).toBeNull()
    expect(kept()).toEqual([])
  })

  it('never names a size like the limit it is above', async () => {
    setup()
    views(view('succeeded'))
    vi.mocked(api.fetchMediaArtifact).mockRejectedValue(new api.ArtifactTooLargeError(200 * 1024 * 1024 + 1))
    const run = generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(20_000)
    await run
    expect(failure()?.message).toMatch(/^This video has 201 MB, more than the 200 MB a chat stores\./)
  })

  it('says how a failed one ended, and nothing about stopping meanwhile', async () => {
    entry({ ended: true })
    setup([prompt])
    // The charge isn't settled yet: it takes a few looks.
    views(view('failed', { charge: null }), view('failed', { charge: null }), view('failed'))
    const resumed = resumeVideoJobs(CHAT)
    await tick(100)
    expect(Object.values(useMediaJobStore.getState().jobs)).toMatchObject([{ jobId: JOB, ended: true }])
    const shown = render(createElement(MediaJobNotice, { chatId: CHAT, modelName: (id: string) => id }))
    expect(shown.container.textContent).toBe('')
    // A job the user stopped is shown.
    act(() => useMediaJobStore.setState((s) => ({ jobs: Object.fromEntries(Object.entries(s.jobs).map(([id, job]) => [id, { ...job, ended: undefined }])) })))
    expect(shown.container.textContent).toContain('Stopping the video with')
    shown.unmount()
    await tick(20_000)
    await resumed
    expect(failure()).toMatchObject({ info: true, message: 'This video couldn’t be made. You weren’t charged. If it happens again, change the description.' })
    expect(kept()).toEqual([])
    expect(useMediaJobStore.getState().jobs).toEqual({})
  })

  it('is not saved again by itself when the last attempt never finished', async () => {
    entry({ saving: true })
    setup([prompt])
    await resumeVideoJobs(CHAT)
    expect(api.getMediaJob).not.toHaveBeenCalled()
    expect(failure()).toMatchObject({ action: 'Try again', download: { name: 'video.mp4' }, jobId: JOB })
  })

  it('says that it has expired once the file is gone', async () => {
    entry()
    setup([prompt])
    views(view('succeeded', { artifacts: [{ index: 0, content_type: 'video/mp4', available: false }] }))
    const resumed = resumeVideoJobs(CHAT)
    await tick(20_000)
    await resumed
    expect(failure()?.message).toBe('The video was made and charged, but it has expired. Making it again is charged again.')
    expect(failure()).not.toHaveProperty('download')
    expect(kept()).toEqual([])
  })

  it('asks before it repeats a request that was never confirmed', async () => {
    entry({ jobId: undefined })
    setup([prompt])
    await resumeVideoJobs(CHAT)
    expect(api.generateMedia).not.toHaveBeenCalled()
    expect(failure()).toMatchObject({ requestId: 'r1', action: 'Try again' })
  })

  it('is forgotten with its message, and never shown to another account', async () => {
    entry({ parentId: 'deleted' })
    setup([prompt])
    await resumeVideoJobs(CHAT)
    expect(kept()).toEqual([])
    keepVideoJob('someone-else', { requestId: 'r9', jobId: JOB, chatId: CHAT, parentId: 'u1', model: MODEL, video, startedAt: Date.now() })
    await resumeVideoJobs(CHAT)
    expect(api.getMediaJob).not.toHaveBeenCalled()
  })

  it('of an incognito chat is kept in memory only', async () => {
    setup([], 'incognito-1')
    views(view('running'))
    void generateImageMessage({ prompt: 'x', model: MODEL, video })
    await tick(100)
    expect(kept('incognito-1')).toHaveLength(1)
    expect(Object.keys(localStorage)).toEqual([])
  })
})
