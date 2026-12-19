import { describe, expect, it } from 'vitest'
import { hydratePreferencesFromStorage, NEW_CHAT_TOOLS_KEY, usePreferencesStore } from './preferencesStore'

const tools = () => {
  const s = usePreferencesStore.getState()
  return { web: s.webSearchEnabled, image: s.imageToolEnabled, key: s.toolsChatKey }
}

describe('per-chat tool toggles', () => {
  it('starts with every tool off on the new-chat screen', () => {
    expect(tools()).toEqual({ web: false, image: false, key: NEW_CHAT_TOOLS_KEY })
  })

  it('remembers each chat’s toggles and restores them when the chat is selected again', () => {
    const store = usePreferencesStore.getState()
    store.selectChatTools('chat-a')
    store.setChatTools({ webSearchEnabled: true })
    store.selectChatTools('chat-b')
    expect(tools()).toEqual({ web: false, image: false, key: 'chat-b' })
    usePreferencesStore.getState().setChatTools({ imageToolEnabled: true })
    usePreferencesStore.getState().selectChatTools('chat-a')
    expect(tools()).toEqual({ web: true, image: false, key: 'chat-a' })
    usePreferencesStore.getState().selectChatTools('chat-b')
    expect(tools()).toEqual({ web: false, image: true, key: 'chat-b' })
  })

  it('starts a fresh new chat with every tool off, whatever the last new-chat screen had', () => {
    const store = usePreferencesStore.getState()
    store.setChatTools({ webSearchEnabled: true, imageToolEnabled: true })
    store.selectChatTools('chat-a')
    usePreferencesStore.getState().selectChatTools(NEW_CHAT_TOOLS_KEY, { fresh: true })
    expect(tools()).toEqual({ web: false, image: false, key: NEW_CHAT_TOOLS_KEY })
  })

  it('carries the new-chat screen’s toggles into the chat its first message creates', () => {
    const store = usePreferencesStore.getState()
    store.setChatTools({ webSearchEnabled: true })
    store.selectChatTools('created', { carryOver: true })
    expect(tools()).toEqual({ web: true, image: false, key: 'created' })
    usePreferencesStore.getState().selectChatTools('other')
    usePreferencesStore.getState().selectChatTools('created')
    expect(tools()).toEqual({ web: true, image: false, key: 'created' })
  })

  it('never writes the toggles to storage, and ignores toggle keys found there', () => {
    usePreferencesStore.getState().setChatTools({ webSearchEnabled: true })
    usePreferencesStore.getState().set({ viewMode: 'tree' })
    const saved = localStorage.getItem('chutes_chat_ui_memory') ?? ''
    expect(saved).toContain('tree')
    expect(saved).not.toMatch(/webSearch|imageTool/)

    usePreferencesStore.getState().reset()
    localStorage.setItem('chutes_chat_ui_memory', JSON.stringify({ webSearchEnabled: true, imageToolEnabled: true, viewMode: 'flow' }))
    hydratePreferencesFromStorage()
    expect(tools()).toEqual({ web: false, image: false, key: NEW_CHAT_TOOLS_KEY })
    expect(usePreferencesStore.getState().viewMode).toBe('flow')
  })
})
