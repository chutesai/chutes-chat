import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

vi.mock('@/lib/stores/messageOperations', () => ({
  loadSiblingsBatch: vi.fn(async () => undefined),
}))

import * as messageOps from '@/lib/stores/messageOperations'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { useBatchSiblingLoader, useSiblingLoader } from './useSiblingLoader'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

// After a reload only the active branch is loaded: the reply's rerolled
// siblings are still on the server.
function loadReplyWithUnloadedSiblings() {
  const chatId = 'chat-unloaded-siblings'
  const user = makeMessage({ id: 'user-1', chatId, content: 'Hi', sender: 'user', timestamp: '2026-10-01T00:00:00.000Z' })
  const reply = makeMessage({
    id: 'reply-1', chatId, content: 'Reply', sender: 'assistant', timestamp: '2026-10-01T00:00:01.000Z',
    parent_message_id: user.id, has_siblings: true,
  })
  useMessageGraphStore.getState().loadChat(chatId, [user, reply], reply.id)
  return { chatId, user, reply }
}

describe('sibling loaders', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(messageOps.loadSiblingsBatch).mockClear()
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('useSiblingLoader batches the fetch for a reply whose siblings are not loaded', async () => {
    const { reply } = loadReplyWithUnloadedSiblings()

    renderHook(() => useSiblingLoader(reply.id, true))
    await act(async () => { await vi.advanceTimersByTimeAsync(60) })

    expect(messageOps.loadSiblingsBatch).toHaveBeenCalledWith([reply.id])
  })

  it('useSiblingLoader coalesces several rows into one batch', async () => {
    const { user, reply } = loadReplyWithUnloadedSiblings()
    useMessageGraphStore.getState().updateNodeMessage(user.id, { has_siblings: true })

    renderHook(() => useSiblingLoader(reply.id, true))
    renderHook(() => useSiblingLoader(user.id, true))
    await act(async () => { await vi.advanceTimersByTimeAsync(60) })

    expect(messageOps.loadSiblingsBatch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(messageOps.loadSiblingsBatch).mock.calls[0][0].sort()).toEqual([reply.id, user.id].sort())
  })

  it('useSiblingLoader does nothing for the "" sentinel or a message without siblings', async () => {
    const { user } = loadReplyWithUnloadedSiblings()
    renderHook(() => useSiblingLoader(''))
    renderHook(() => useSiblingLoader(user.id))
    await act(async () => { await vi.advanceTimersByTimeAsync(60) })
    expect(messageOps.loadSiblingsBatch).not.toHaveBeenCalled()
  })

  it('useBatchSiblingLoader fetches branches for a reply whose siblings are not loaded', async () => {
    const { chatId, reply } = loadReplyWithUnloadedSiblings()
    const replyMessage = useMessageGraphStore.getState().nodes.get(reply.id)!.message

    renderHook(() => useBatchSiblingLoader([replyMessage], chatId))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(messageOps.loadSiblingsBatch).toHaveBeenCalledWith([reply.id])
  })

  it('useBatchSiblingLoader skips a reply whose siblings are already in the graph', async () => {
    const { chatId, user, reply } = loadReplyWithUnloadedSiblings()
    useMessageGraphStore.getState().addNode(makeMessage({
      id: 'reply-2', chatId, content: 'Other', sender: 'assistant', timestamp: '2026-10-01T00:00:02.000Z',
      parent_message_id: user.id, has_siblings: true, is_fork: true,
    }), user.id, 'stored')
    const replyMessage = useMessageGraphStore.getState().nodes.get(reply.id)!.message

    renderHook(() => useBatchSiblingLoader([replyMessage], chatId))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(messageOps.loadSiblingsBatch).not.toHaveBeenCalled()
  })
})
