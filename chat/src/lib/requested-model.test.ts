import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImageModel } from './api'
import {
  REQUESTED_MODEL_TTL_MS,
  captureRequestedModel,
  requestedModelParam,
  resolveRequestedModel,
  takeRequestedModel,
} from './requested-model'

const IMAGES: ImageModel[] = [
  { id: 'z-image-turbo', name: 'Z-Image Turbo', slug: 'vonkaiser-z-image-turbo', kind: 'generate' },
  { id: 'hunyuan-image-3-TEE', name: 'HunyuanImage 3 (edit)', slug: 'vonkaiser-hunyuan-image-3-tee', kind: 'edit' },
  { id: 'hunyuan-image-3-TEE', name: 'HunyuanImage 3', slug: 'vonkaiser-hunyuan-image-3-tee', kind: 'generate' },
  { id: 'Qwen-Image-Edit-2511', name: 'Qwen Image Edit', slug: 'vonkaiser-qwen-image-edit-2511', kind: 'edit' },
]
const CHAT = [
  { id: 'Qwen/Qwen3.6-27B-TEE', chute_id: '7aa5e899-c0ba-5482-af48-d3f31d635c9f' },
  { id: 'zai-org/GLM-5.3', chute_id: '1ebb4c96-21fb-5c6f-b5ab-d4aeaa869603' },
]

beforeEach(() => {
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('requested model links', () => {
  it('takes ?model= off the address, keeps the rest of the query, and keeps the model for the chat', () => {
    window.history.replaceState({ k: 1 }, '', '/?utm_source=chutes.ai&model=zai-org%2FGLM-5.3&utm_medium=model-page#top')
    captureRequestedModel()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?utm_source=chutes.ai&utm_medium=model-page#top')
    expect(window.history.state).toEqual({ k: 1 })
    expect(takeRequestedModel()).toBe('zai-org/GLM-5.3')
    // Used once.
    expect(takeRequestedModel()).toBeNull()
  })

  it('survives a reload of another page in the same tab (sign-in, PIN) until it expires', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T10:00:00Z'))
    window.history.replaceState(null, '', '/?model=z-image-turbo')
    captureRequestedModel()
    window.history.replaceState(null, '', '/auth/callback/')
    captureRequestedModel()
    vi.setSystemTime(new Date(Date.now() + REQUESTED_MODEL_TTL_MS - 1000))
    expect(takeRequestedModel()).toBe('z-image-turbo')

    window.history.replaceState(null, '', '/?model=z-image-turbo')
    captureRequestedModel()
    vi.setSystemTime(new Date(Date.now() + REQUESTED_MODEL_TTL_MS + 1000))
    expect(takeRequestedModel()).toBeNull()
  })

  it('ignores the parameter on other pages and on a link to a chat', () => {
    window.history.replaceState(null, '', '/library/?model=zai-org%2FGLM-5.3')
    captureRequestedModel()
    expect(window.location.search).toBe('?model=zai-org%2FGLM-5.3')
    expect(takeRequestedModel()).toBeNull()

    window.history.replaceState(null, '', '/?c=chat-1&model=zai-org%2FGLM-5.3')
    captureRequestedModel()
    expect(window.location.search).toBe('?c=chat-1')
    expect(takeRequestedModel()).toBeNull()
  })

  it('keeps nothing that cannot be a model id', () => {
    for (const value of ['', ' ', '<img src=x onerror=alert(1)>', 'a b', '"quoted"', 'x'.repeat(201), '/leading-slash', 'javascript:alert(1)//x y']) {
      expect(requestedModelParam(value), value).toBeNull()
    }
    for (const value of ['Qwen/Qwen3.6-27B-TEE', 'z-image-turbo', '7aa5e899-c0ba-5482-af48-d3f31d635c9f', 'org/model:v1.2_x']) {
      expect(requestedModelParam(value), value).toBe(value)
    }
    window.history.replaceState(null, '', '/?model=%3Cscript%3E')
    captureRequestedModel()
    expect(window.location.search).toBe('')
    expect(takeRequestedModel()).toBeNull()
  })

  it('drops a malformed or future-dated stored request', () => {
    sessionStorage.setItem('chutes_chat_requested_model', '{not json')
    expect(takeRequestedModel()).toBeNull()
    sessionStorage.setItem('chutes_chat_requested_model', JSON.stringify({ model: 'zai-org/GLM-5.3', at: Date.now() + 10 * 60_000 }))
    expect(takeRequestedModel()).toBeNull()
    sessionStorage.setItem('chutes_chat_requested_model', JSON.stringify({ model: '<b>', at: Date.now() }))
    expect(takeRequestedModel()).toBeNull()
  })

  it('names a chat model by id or chute ID, and an image model by id or slug (its generation entry first)', () => {
    expect(resolveRequestedModel('zai-org/GLM-5.3', CHAT, IMAGES)).toEqual({ kind: 'chat', id: 'zai-org/GLM-5.3' })
    expect(resolveRequestedModel('7aa5e899-c0ba-5482-af48-d3f31d635c9f', CHAT, IMAGES)).toEqual({ kind: 'chat', id: 'Qwen/Qwen3.6-27B-TEE' })
    expect(resolveRequestedModel('ZAI-ORG/glm-5.3', CHAT, IMAGES)).toEqual({ kind: 'chat', id: 'zai-org/GLM-5.3' })
    expect(resolveRequestedModel('z-image-turbo', CHAT, IMAGES)).toEqual({ kind: 'image', model: IMAGES[0] })
    expect(resolveRequestedModel('hunyuan-image-3-TEE', CHAT, IMAGES)).toEqual({ kind: 'image', model: IMAGES[2] })
    expect(resolveRequestedModel('vonkaiser-qwen-image-edit-2511', CHAT, IMAGES)).toEqual({ kind: 'image', model: IMAGES[3] })
    expect(resolveRequestedModel('retired/Model', CHAT, IMAGES)).toBeNull()
    expect(resolveRequestedModel('z-image-turbo', CHAT)).toBeNull()
  })
})
