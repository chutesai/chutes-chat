import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, getChats: vi.fn(), getEncryptedMessages: vi.fn(), activateReroll: vi.fn() }
})

import * as api from '@/lib/api'
import { Aad, EncryptionService, type AadContext } from '@/lib/encryption'
import { useChatListStore } from '@/lib/stores/chatListStore'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { idbGet } from './idb'
import { clearLocalSearchData, getLocalSearchIndex, runSearchBackfill, startLocalSearch, stopLocalSearch } from './search-controller'
import { emitChatDeleted, emitMessagesDeleted } from './search-events'
import { indexKey, LocalSearchIndex, makeSnippet, messageToDoc } from './search-index'

const USER = 'user-1'

function msg(id: string, chatId: string, content: string, extra: Partial<Message> = {}): Message {
  return { id, chatId, content, sender: 'user', timestamp: '2026-12-01T10:00:00.000Z', ...extra }
}

async function cacheDek() {
  EncryptionService.cacheDek(USER, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
}

beforeEach(async () => {
  await clearLocalSearchData()
  await cacheDek()
})

afterEach(() => {
  stopLocalSearch({ discard: true })
  EncryptionService.clearCachedDek()
  vi.clearAllMocks()
})

describe('LocalSearchIndex', () => {
  it('finds messages and titles by prefix, with reasoning and attachment names indexed too', () => {
    const index = new LocalSearchIndex(USER, -1)
    index.upsertTitle('c1', 'Sourdough baking')
    index.upsertMessages('c1', [
      msg('m1', 'c1', 'How long should the levain rest?'),
      msg('m2', 'c1', '<think>consider hydration</think>About four hours at room temperature.', { sender: 'assistant', model: 'm' }),
      msg('m3', 'c1', 'See the file', { attachments: [{ file_id: 'f', name: 'starter-schedule.pdf', mime: 'application/pdf', size: 1, kind: 'pdf' }] }),
    ])
    expect(index.search('levai').map((h) => h.messageId)).toEqual(['m1'])
    expect(index.search('sourd')[0]).toMatchObject({ kind: 'title', chatId: 'c1' })
    expect(index.search('hydration').map((h) => h.messageId)).toEqual(['m2'])
    expect(index.search('schedule').map((h) => h.messageId)).toEqual(['m3'])
    // Visible text outranks the same word only in reasoning.
    index.upsertMessage('c1', msg('m4', 'c1', 'hydration percentage matters'))
    expect(index.search('hydration')[0].messageId).toBe('m4')
  })

  it('updates incrementally: unchanged upserts are no-ops, edits replace, deletes remove', () => {
    const index = new LocalSearchIndex(USER, -1)
    expect(index.upsertMessage('c1', msg('m1', 'c1', 'alpha bravo'))).toBe(true)
    expect(index.upsertMessage('c1', msg('m1', 'c1', 'alpha bravo'))).toBe(false)
    index.upsertMessage('c1', msg('m1', 'c1', 'charlie delta'))
    expect(index.search('alpha')).toEqual([])
    expect(index.search('charlie')).toHaveLength(1)
    index.upsertMessage('c2', msg('m2', 'c2', 'charlie echo'))
    index.removeMessages(['m1'])
    expect(index.search('charlie').map((h) => h.messageId)).toEqual(['m2'])
    index.upsertTitle('c2', 'Echo chamber')
    index.removeChat('c2')
    expect(index.search('echo')).toEqual([])
    expect(index.documentCount).toBe(0)
  })

  it('persists encrypted with the DEK in IndexedDB and loads it back', async () => {
    const index = new LocalSearchIndex(USER, -1)
    index.upsertTitle('c1', 'Secret project')
    index.upsertMessage('c1', msg('m1', 'c1', 'the launch codes are blue'))
    index.markChatIndexed('c1', '2026-12-01T10:00:00.000Z')
    expect(await index.save()).toBe(true)

    const stored = await idbGet<{ v: number; iv: Uint8Array; ct: ArrayBuffer }>(indexKey(USER))
    expect(stored?.iv.byteLength).toBe(12)
    const raw = new TextDecoder('latin1').decode(new Uint8Array(stored!.ct))
    expect(raw).not.toContain('launch')
    expect(raw).not.toContain('Secret')

    const reloaded = new LocalSearchIndex(USER, -1)
    expect(await reloaded.load()).toBe('loaded')
    expect(reloaded.search('launch').map((h) => h.messageId)).toEqual(['m1'])
    expect(reloaded.isChatIndexed('c1', '2026-12-01T10:00:00.000Z')).toBe(true)
    expect(reloaded.isChatIndexed('c1', '2026-12-02T00:00:00.000Z')).toBe(false)

    // Bound as the search index of this user: it doesn't open as anything else.
    await expect(EncryptionService.decryptBytes({ iv: new Uint8Array(stored!.iv), ciphertext: new Uint8Array(stored!.ct) }, USER, Aad.searchIndex()))
      .resolves.toBeDefined()
    await expect(EncryptionService.decryptBytes({ iv: new Uint8Array(stored!.iv), ciphertext: new Uint8Array(stored!.ct) }, USER, Aad.customInstructions()))
      .rejects.toBeDefined()
  })

  it('drops an index that no longer decrypts (another DEK) and starts over', async () => {
    const index = new LocalSearchIndex(USER, -1)
    index.upsertMessage('c1', msg('m1', 'c1', 'old secret'))
    await index.save()
    await cacheDek() // a different DEK
    const reloaded = new LocalSearchIndex(USER, -1)
    expect(await reloaded.load()).toBe('discarded')
    expect(reloaded.documentCount).toBe(0)
    expect(await idbGet(indexKey(USER))).toBeUndefined()
  })
})

describe('messageToDoc', () => {
  it('indexes plain text, so snippets never show markdown syntax', () => {
    const doc = messageToDoc('chat-1', {
      id: 'm1',
      sender: 'assistant',
      content: '<think>plan **the** trip</think>## Lisbon\n\n**Day one:** walk up to [Santa Luzia](https://example.com) and eat `pastéis` [1]',
    } as never)
    expect(doc?.text).toBe('Lisbon Day one: walk up to Santa Luzia and eat pastéis')
    expect(doc?.reasoning).toBe('plan the trip')
    const snippet = makeSnippet(doc!.text, ['day']).map((p) => p.text).join('')
    expect(snippet).not.toMatch(/[*#`[\]]/)
  })
})

describe('makeSnippet', () => {
  it('cuts a window around the first match and marks every term', () => {
    const text = `${'x '.repeat(100)}the quick brown fox jumps over the lazy dog ${'y '.repeat(100)}`
    const parts = makeSnippet(text, ['fox', 'lazy'], 30)
    expect(parts[0].text.startsWith('…')).toBe(true)
    expect(parts.at(-1)!.text.endsWith('…')).toBe(true)
    expect(parts.filter((p) => p.highlight).map((p) => p.text)).toEqual(['fox', 'lazy'])
  })

  it('never treats text as markup', () => {
    const parts = makeSnippet('<img src=x onerror=alert(1)> hello', ['hello'])
    expect(parts.map((p) => p.text).join('')).toBe('<img src=x onerror=alert(1)> hello')
  })
})

describe('search controller', () => {
  it('indexes decrypted messages from the graph, removes deleted ones, and clears on sign-out', async () => {
    useChatListStore.getState().setChats([{ id: 'c1', title: 'Garden notes' }])
    const index = await startLocalSearch({ userId: USER }, { backfill: false, syncDelayMs: 0 })
    expect(index).toBeTruthy()
    expect(index!.search('garden')[0]).toMatchObject({ kind: 'title', chatId: 'c1' })

    const graph = useMessageGraphStore.getState()
    graph.setCurrentChat({ id: 'c1', title: 'Garden notes' })
    graph.loadChat('c1', [msg('m1', 'c1', 'tomatoes need sun'), msg('m2', 'c1', 'basil likes water', { parent_message_id: 'm1', sender: 'assistant' })], 'm2')
    await vi.waitFor(() => expect(index!.search('tomatoes')).toHaveLength(1))
    // A pending (unsaved) node isn't indexed until it is stored.
    graph.addNode(msg('m3', 'c1', 'zucchini plans', { parent_message_id: 'm2' }), 'm2', 'pending')
    await new Promise((r) => setTimeout(r, 10))
    expect(index!.search('zucchini')).toEqual([])
    graph.updateNodeStatus('m3', 'stored')
    graph.updateNodeMessage('m3', { content: 'zucchini plans' })
    await vi.waitFor(() => expect(index!.search('zucchini')).toHaveLength(1))

    emitMessagesDeleted('c1', ['m1'])
    expect(index!.search('tomatoes')).toEqual([])
    emitChatDeleted('c1')
    expect(index!.search('basil')).toEqual([])

    await index!.save()
    index!.upsertMessage('c9', msg('m9', 'c9', 'still here'))
    await index!.save()
    expect(await idbGet(indexKey(USER))).toBeDefined()
    await clearLocalSearchData()
    expect(getLocalSearchIndex()).toBeNull()
    expect(await idbGet(indexKey(USER))).toBeUndefined()
  })

  it('indexes the chat being left at once, even inside the debounce window', async () => {
    const index = await startLocalSearch({ userId: USER }, { backfill: false, syncDelayMs: 60_000 })
    const graph = useMessageGraphStore.getState()
    graph.setCurrentChat({ id: 'c7', title: null })
    graph.loadChat('c7', [msg('m7', 'c7', 'platypus facts')], 'm7')
    expect(index!.search('platypus')).toEqual([])
    graph.reset({ keepInFlightStream: true })
    expect(index!.search('platypus').map((h) => h.messageId)).toEqual(['m7'])
  })

  it('never indexes an incognito chat, while it is open or when it is left', async () => {
    const index = await startLocalSearch({ userId: USER }, { backfill: false, syncDelayMs: 0 })
    const graph = useMessageGraphStore.getState()
    const chatId = 'incognito-5d1c9a2e-0f4b-4e8e-9a51-6b7f2c3d4e5f'
    graph.setCurrentChat({ id: chatId, title: null })
    graph.loadChat(chatId, [msg('i1', chatId, 'ocelot whispers')], 'i1')
    await new Promise((r) => setTimeout(r, 10))
    expect(index!.search('ocelot')).toEqual([])
    graph.reset()
    expect(index!.search('ocelot')).toEqual([])
  })

  it('backfills each chat’s active path newest first, skipping chats already indexed', async () => {
    const enc = async (text: string, ctx: AadContext) => (await EncryptionService.encryptMessage(text, USER, ctx))
    const rows = await Promise.all([
      { id: 'c1', last_activity: '2026-12-02T00:00:00Z', title: 'Newest' },
      { id: 'c2', last_activity: '2026-12-01T00:00:00Z', title: 'Older' },
    ].map(async (c) => {
      const t = await enc(c.title, Aad.title(c.id))
      return { id: c.id, last_activity: c.last_activity, title_encrypted: t.encryptedContent, title_iv: t.iv, title_enc_version: 3 }
    }))
    vi.mocked(api.getChats).mockResolvedValueOnce(rows)
    const bodies: Record<string, string> = { c1: 'kiwi smoothie recipe', c2: JSON.stringify({ v: 1, text: 'mango lassi', citations: [{ url: 'https://x', title: 'Lassi history' }] }) }
    vi.mocked(api.getEncryptedMessages).mockImplementation(async (chatId) => {
      const ct = await enc(bodies[chatId], Aad.message(chatId, `${chatId}-m`))
      return { active_message_id: `${chatId}-m`, messages: [{ id: `${chatId}-m`, sender: 'user', encrypted_content: ct.encryptedContent, iv: ct.iv, salt: '', enc_version: 3, timestamp: 't' }] }
    })
    const index = new LocalSearchIndex(USER, -1)
    index.markChatIndexed('c2', '2026-12-01T00:00:00Z') // already done at this activity
    const progress: number[] = []
    await runSearchBackfill({ index, creds: { userId: USER }, signal: new AbortController().signal, delayMs: 0, onProgress: (n) => progress.push(n) })
    expect(vi.mocked(api.getEncryptedMessages).mock.calls.map((c) => c[0])).toEqual(['c1'])
    expect(index.search('kiwi')[0].messageId).toBe('c1-m')
    expect(index.search('Older')[0]).toMatchObject({ kind: 'title', chatId: 'c2' })
    expect(progress).toEqual([1, 2])
    expect(index.isChatIndexed('c1', '2026-12-02T00:00:00Z')).toBe(true)
  })

  it('stops when aborted', async () => {
    vi.mocked(api.getChats).mockResolvedValue([{ id: 'c1', last_activity: 'a' }, { id: 'c2', last_activity: 'b' }])
    const controller = new AbortController()
    vi.mocked(api.getEncryptedMessages).mockImplementation(async () => {
      controller.abort()
      return { active_message_id: null, messages: [] }
    })
    const index = new LocalSearchIndex(USER, -1)
    await runSearchBackfill({ index, creds: { userId: USER }, signal: controller.signal, delayMs: 0 })
    expect(api.getEncryptedMessages).toHaveBeenCalledTimes(1)
  })
})
