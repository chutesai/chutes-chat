import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from './auth'
import { generateImage, generateTitle, getImageModels, clearImageModelCache, listFiles, sendMessage, type ImageFrame, type ToolStatusFrame } from './api'

function sseResponse(frames: unknown[]): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

beforeEach(() => {
  // A signed-in session: its CSRF token from the session read.
  auth.setCsrfToken('csrf-token')
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearImageModelCache()
})

describe('/send tool frames', () => {
  it('parses tool_status, citations and image frames and sends the tools flags', async () => {
    const fetchMock = vi.fn(async () => sseResponse([
      { type: 'start', generation_id: 'g', user_message_id: 'u', assistant_message_id: 'a' },
      { type: 'tool_status', tool: 'web_search', query: 'q', status: 'running' },
      { type: 'tool_status', tool: 'web_search', query: 'q', status: 'done' },
      { type: 'tool_status', tool: 'mystery', status: 'done' },
      { type: 'tool_status', tool: 'generate_image', query: 'a fox', status: 'error', error: 'Your Chutes balance is too low.', kind: 'chutes_balance' },
      { type: 'citations', sources: [{ url: 'https://x.y', title: 'X', snippet: '' }, { title: 'no url' }] },
      { type: 'image', b64: 'AAAA', mime: 'image/png', model: 'img', prompt: 'p', width: 4, height: 4, edit_of: 'f1' },
      { type: 'chunk', content: 'TEST_RESPONSE' },
      { type: 'done', full_response: 'TEST_RESPONSE', generation_id: 'g', user_message_id: 'u', assistant_message_id: 'a' },
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const tools: ToolStatusFrame[] = []
    const citations: unknown[] = []
    const images: ImageFrame[] = []
    let done = ''
    await sendMessage({
      chatId: 'c', message: 'm', messageHistory: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }],
      model: 'tool-model', maxTokens: 10, tools: { web_search: true, generate_image: true, image_model: 'img', image_edit_model: 'edit' },
      onToolStatus: (f) => tools.push(f), onCitations: (s) => citations.push(...s), onImage: (f) => images.push(f),
      onChunk: () => {}, onDone: (full) => { done = full }, onError: (e) => { throw new Error(e) },
    })
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body.tools).toEqual({ generate_image: true, image_model: 'img', image_edit_model: 'edit' })
    expect(body.message_history[0].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } })
    expect(tools).toEqual([
      { tool: 'web_search', query: 'q', status: 'running' },
      { tool: 'web_search', query: 'q', status: 'done' },
      { tool: 'generate_image', query: 'a fox', status: 'error', error: 'Your Chutes balance is too low.', kind: 'chutes_balance' },
    ])
    expect(citations).toEqual([{ url: 'https://x.y', title: 'X' }])
    expect(images).toEqual([{ b64: 'AAAA', mime: 'image/png', model: 'img', prompt: 'p', width: 4, height: 4, edit_of: 'f1' }])
    expect(done).toBe('TEST_RESPONSE')
  })

  it('omits tools when none are on', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'done', full_response: '' }]))
    vi.stubGlobal('fetch', fetchMock)
    await sendMessage({ chatId: 'c', message: 'm', messageHistory: [], model: 'x', maxTokens: 1, tools: { web_search: false }, onChunk: () => {}, onDone: () => {}, onError: () => {} })
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body).not.toHaveProperty('tools')
  })

  it('never asks /send for web search, which runs only in the end-to-end encrypted tool loop', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'done', full_response: '' }]))
    vi.stubGlobal('fetch', fetchMock)
    await sendMessage({ chatId: 'c', message: 'm', messageHistory: [], model: 'x', maxTokens: 1, tools: { web_search: true, generate_image: false, image_model: 'img' }, onChunk: () => {}, onDone: () => {}, onError: () => {} })
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body).not.toHaveProperty('tools')
  })
})

describe('image, title and library endpoints', () => {
  it('generateImage posts the model, prompt and input images; errors carry the server detail', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ b64: 'AA', mime: 'image/png', model: 'm', width: 1, height: 1 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'The image model is unavailable.' }), { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await generateImage({ model: 'm', prompt: 'p', input_images: ['data:image/png;base64,AA'] })).toMatchObject({ b64: 'AA' })
    // Each call carries a fresh request_id, the id Stop cancels it by (api.cancel.test.ts).
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ model: 'm', prompt: 'p', input_images: ['data:image/png;base64,AA'], request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    await expect(generateImage({ model: 'm', prompt: 'p' })).rejects.toMatchObject({ status: 503, message: 'The image model is unavailable.' })
  })

  it('getImageModels normalizes kinds and caches for a while', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      models: [{ id: 'a', kind: 'edit', max_input_images: 3 }, { id: 'a', kind: 'generate' }, { id: 'b' }, { nope: 1 }],
      defaults: { generate: 'b', edit: 'a' },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { models, defaults } = await getImageModels()
    expect(models.map((m) => [m.id, m.kind])).toEqual([['a', 'edit'], ['a', 'generate'], ['b', 'generate']])
    expect(defaults).toEqual({ generate: 'b', edit: 'a' })
    await getImageModels()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('generateTitle returns the title', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: 'Test title: hello there friend' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await generateTitle('hello there friend')).toBe('Test title: hello there friend')
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ text: 'hello there friend', request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  })

  it('listFiles accepts files/items arrays and normalizes ids', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: 'f1', thumbnail: { file_id: 't1' } }], next_cursor: 'c2' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const page = await listFiles({ limit: 5, cursor: 'c1' })
    expect(page).toEqual({ files: [expect.objectContaining({ file_id: 'f1', thumbnail_id: 't1' })], next_cursor: 'c2' })
    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toMatch(/\/files\?cursor=c1&limit=5$/)
  })
})
