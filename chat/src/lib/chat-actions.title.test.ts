import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, updateChatTitle: vi.fn(async () => ({})), generateTitle: vi.fn() }
})

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import {
  autoTitleChat,
  cleanGeneratedTitle,
  generateChatTitle,
  renameChat,
  saveChatSystemPrompt,
  titleGenerationInput,
} from './chat-actions'
import { useChatListStore } from './stores/chatListStore'
import { useMessageGraphStore } from './stores/messageGraphStore'

const CREDS = { userId: 'u1' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({ encryptedContent: `ct:${content}`, iv: 'iv', salt: '', enc_version: 3 }))
  useChatListStore.getState().setChats([{ id: 'c1', title: null }])
})

describe('generated titles', () => {
  it('replaces the first-message title with the generated one, encrypted', async () => {
    await autoTitleChat('c1', 'How do I bake sourdough bread at home with a starter?', CREDS)
    expect(useChatListStore.getState().findChat('c1')?.title).toBe('How do I bake sourdough bread at home with a starter?')
    vi.mocked(api.generateTitle).mockResolvedValue('"Baking Sourdough at Home."')

    expect(await generateChatTitle('c1', 'How do I bake sourdough bread at home with a starter?', '<think>plan</think>Start with a lively starter.', CREDS)).toBe(true)

    expect(api.generateTitle).toHaveBeenCalledWith('How do I bake sourdough bread at home with a starter?\n\nStart with a lively starter.')
    expect(api.updateChatTitle).toHaveBeenLastCalledWith('c1', { title_encrypted: 'ct:Baking Sourdough at Home', title_iv: 'iv', title_enc_version: 3 })
    // Bound to the chat it titles.
    expect(EncryptionService.encryptMessage).toHaveBeenLastCalledWith('Baking Sourdough at Home', 'u1', Aad.title('c1'))
    expect(useChatListStore.getState().findChat('c1')?.title).toBe('Baking Sourdough at Home')
  })

  it('keeps the first-message title when generation fails', async () => {
    await autoTitleChat('c1', 'hello there friend', CREDS)
    vi.mocked(api.generateTitle).mockRejectedValue(new api.ApiError('upstream', 502))
    expect(await generateChatTitle('c1', 'hello there friend', 'hi', CREDS)).toBe(false)
    expect(useChatListStore.getState().findChat('c1')?.title).toBe('hello there friend')
    expect(api.updateChatTitle).toHaveBeenCalledTimes(1)
  })

  it('never overwrites a title the user chose (also mid-request)', async () => {
    await autoTitleChat('c1', 'first words', CREDS)
    let resolve!: (title: string) => void
    vi.mocked(api.generateTitle).mockReturnValue(new Promise((r) => { resolve = r }))
    const pending = generateChatTitle('c1', 'first words', 'reply', CREDS)
    await renameChat('c1', 'My own title', CREDS)
    resolve('Generated')
    expect(await pending).toBe(false)
    expect(useChatListStore.getState().findChat('c1')?.title).toBe('My own title')

    vi.mocked(api.generateTitle).mockResolvedValue('Generated')
    expect(await generateChatTitle('c1', 'first words', 'reply', CREDS)).toBe(false)
    expect(api.generateTitle).toHaveBeenCalledTimes(1)
  })

  it('caps the input at 1,500 characters of the message and 500 of the reply', () => {
    const input = titleGenerationInput('u'.repeat(2000), 'r'.repeat(900))
    expect(input).toBe(`${'u'.repeat(1500)}\n\n${'r'.repeat(500)}`)
    expect(titleGenerationInput('just the prompt', '')).toBe('just the prompt')
  })

  it('tidies generated titles', () => {
    expect(cleanGeneratedTitle('Title: "Rust lifetimes explained."')).toBe('Rust lifetimes explained')
    expect(cleanGeneratedTitle('<think>hmm</think>\n  Test title: hello there friend')).toBe('Test title: hello there friend')
    expect(cleanGeneratedTitle('   ')).toBeNull()
    expect(cleanGeneratedTitle('x'.repeat(200))?.length).toBe(80)
  })
})

describe('an incognito chat', () => {
  const chatId = 'incognito-5d1c9a2e-0f4b-4e8e-9a51-6b7f2c3d4e5f'

  it('gets no title: no model call reads it and nothing is saved', async () => {
    await autoTitleChat(chatId, 'A private question', CREDS)
    expect(await generateChatTitle(chatId, 'A private question', 'An answer', CREDS)).toBe(false)
    expect(api.generateTitle).not.toHaveBeenCalled()
    expect(api.updateChatTitle).not.toHaveBeenCalled()
    expect(EncryptionService.encryptMessage).not.toHaveBeenCalled()
  })

  it('keeps its system prompt on the open chat only', async () => {
    const graph = useMessageGraphStore.getState()
    graph.setCurrentChat({ id: chatId, title: null, system_prompt: null })
    await saveChatSystemPrompt(chatId, '  Answer briefly.  ', CREDS)
    expect(useMessageGraphStore.getState().currentChat?.system_prompt).toBe('Answer briefly.')
    expect(EncryptionService.encryptMessage).not.toHaveBeenCalled()
    graph.reset()
  })
})

