import { describe, expect, it } from 'vitest'

import {
  DEFAULT_CHAT_MODEL,
  loadModelFallbackNotices,
  planModelFallback,
  saveModelFallbackNotices,
  unavailableModelFallback,
} from './model-fallback'

const catalog = (...ids: string[]) => ids.map((id) => ({ id }))
const NOTICE = `This chat's model, gone/model, is no longer available, so ${DEFAULT_CHAT_MODEL} is being used instead. You can pick a different model in the chat settings.`

describe('unavailableModelFallback', () => {
  it('keeps a listed model and waits for the catalog', () => {
    expect(unavailableModelFallback('a/one', catalog('a/one', DEFAULT_CHAT_MODEL))).toBeNull()
    expect(unavailableModelFallback('gone/model', [])).toBeNull()
  })

  it('prefers the default model, else the first listed', () => {
    expect(unavailableModelFallback('gone/model', catalog('a/one', DEFAULT_CHAT_MODEL))).toBe(DEFAULT_CHAT_MODEL)
    expect(unavailableModelFallback('gone/model', catalog('a/one', 'b/two'))).toBe('a/one')
  })
})

describe('planModelFallback', () => {
  const available = catalog('a/one', DEFAULT_CHAT_MODEL)

  it('swaps quietly outside a chat, even when the account default is gone', () => {
    expect(planModelFallback({
      selected: 'gone/model', available, chatId: null, chatModel: undefined, defaultModel: 'gone/model', notified: new Set(),
    })).toEqual({ replacement: DEFAULT_CHAT_MODEL, notice: null })
  })

  it("tells a chat saved on the missing model once, then swaps quietly", () => {
    const notified = new Set<string>()
    const plan = (chatId: string) => planModelFallback({
      selected: 'gone/model', available, chatId, chatModel: 'gone/model', defaultModel: 'a/one', notified,
    })

    expect(plan('chat-1')).toEqual({ replacement: DEFAULT_CHAT_MODEL, notice: NOTICE })
    expect(plan('chat-1')).toEqual({ replacement: DEFAULT_CHAT_MODEL, notice: null })
    // Another affected chat is told when the user is in it.
    expect(plan('chat-2')?.notice).toBe(NOTICE)
  })

  it('tells a chat running on a missing account default', () => {
    expect(planModelFallback({
      selected: 'gone/model', available, chatId: 'chat-1', chatModel: undefined, defaultModel: 'gone/model', notified: new Set(),
    })?.notice).toBe(NOTICE)
  })

  it("stays quiet in a chat that isn't on the missing model", () => {
    // e.g. the startup selection is a missing default, but this chat has its own working model.
    expect(planModelFallback({
      selected: 'gone/model', available, chatId: 'chat-1', chatModel: 'a/one', defaultModel: 'gone/model', notified: new Set(),
    })).toEqual({ replacement: DEFAULT_CHAT_MODEL, notice: null })
  })

  it('swaps the built-in startup default without a notice', () => {
    expect(planModelFallback({
      selected: DEFAULT_CHAT_MODEL, available: catalog('a/one'), chatId: null, chatModel: undefined, defaultModel: undefined, notified: new Set(),
    })).toEqual({ replacement: 'a/one', notice: null })
  })

  it('does nothing for an available model or before the catalog loads', () => {
    const base = { chatId: 'c', chatModel: 'a/one', defaultModel: undefined, notified: new Set<string>() }
    expect(planModelFallback({ ...base, selected: 'a/one', available })).toBeNull()
    expect(planModelFallback({ ...base, selected: 'gone/model', available: [] })).toBeNull()
  })
})

describe('model fallback notices across reloads', () => {
  const inChat = (notified: Set<string>) => planModelFallback({
    selected: 'gone/model', available: catalog(DEFAULT_CHAT_MODEL), chatId: 'chat-1', chatModel: 'gone/model', defaultModel: undefined, notified,
  })

  it('remembers told chats per user, so refreshing the chat does not repeat the notice', () => {
    const notified = loadModelFallbackNotices('u1')
    expect(inChat(notified)?.notice).toBe(NOTICE)
    saveModelFallbackNotices('u1', notified)

    expect(inChat(loadModelFallbackNotices('u1'))).toEqual({ replacement: DEFAULT_CHAT_MODEL, notice: null })
    expect(inChat(loadModelFallbackNotices('u2'))?.notice).toBe(NOTICE)
  })

  it('ignores corrupt storage', () => {
    localStorage.setItem('chutes_chat_model_fallback_notices:u1', '{nope')
    expect(loadModelFallbackNotices('u1').size).toBe(0)
    localStorage.setItem('chutes_chat_model_fallback_notices:u1', '[1, "ok"]')
    expect([...loadModelFallbackNotices('u1')]).toEqual(['ok'])
  })
})
