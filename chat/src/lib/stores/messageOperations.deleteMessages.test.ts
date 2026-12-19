import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  deleteMessagesBatch: vi.fn(),
  getEncryptedMessages: vi.fn(async () => ({ messages: [], active_message_id: null })),
}))

import * as api from '@/lib/api'
import type { Message } from '@/lib/types'
import { getActivePath } from '@/lib/utils/messageGraph'
import { useMessageGraphStore } from './messageGraphStore'
import { deleteMessages, initMessageOperations, isDeleteInFlight, resetMessageOperationsState } from './messageOperations'

const CHAT_ID = 'chat-multi-delete'

function msg(id: string, sender: 'user' | 'assistant', second: number, parent?: string, extra?: Partial<Message>): Message {
  return {
    id,
    chatId: CHAT_ID,
    content: `${id} text`,
    sender,
    timestamp: `2026-12-01T00:00:${String(second).padStart(2, '0')}.000Z`,
    parent_message_id: parent,
    ...extra,
  } as Message
}

// g -> u1 -> a1 -> u2 -> a2 (active), with a reroll a1b beside a1.
function setup(overrides: Partial<Parameters<typeof initMessageOperations>[0]> = {}) {
  const deps = {
    getCredentials: () => ({ userId: 'user-1' }),
    showAlert: vi.fn(),
    showConfirm: vi.fn(async () => true),
    ...overrides,
  } as unknown as Parameters<typeof initMessageOperations>[0]
  initMessageOperations(deps)
  useMessageGraphStore.getState().loadChat(CHAT_ID, [
    msg('g', 'assistant', 0),
    msg('u1', 'user', 1, 'g'),
    msg('a1b', 'assistant', 2, 'u1', { has_siblings: true }),
    msg('a1', 'assistant', 3, 'u1', { has_siblings: true, is_fork: true }),
    msg('u2', 'user', 4, 'a1'),
    msg('a2', 'assistant', 6, 'u2'),
  ], 'a2')
  return deps
}

function batchResult(overrides: Partial<api.DeleteMessagesBatchResult>): api.DeleteMessagesBatchResult {
  return { message: 'ok', deleted_message_ids: [], missing_message_ids: [], new_active_message_id: null, ...overrides }
}

function expectIntact() {
  const { nodes, activeLeafId } = useMessageGraphStore.getState()
  for (const node of nodes.values()) {
    if (node.parentId) expect(nodes.get(node.parentId)?.childIds).toContain(node.id)
    for (const childId of node.childIds) expect(nodes.get(childId)?.parentId).toBe(node.id)
  }
  if (activeLeafId) expect(nodes.has(activeLeafId)).toBe(true)
}

describe('deleteMessages (multi-select)', () => {
  beforeEach(() => {
    resetMessageOperationsState()
    vi.mocked(api.deleteMessagesBatch).mockReset()
    vi.mocked(api.getEncryptedMessages).mockClear()
  })

  it('closes the conversation up around the deleted messages', async () => {
    const deps = setup()
    vi.mocked(api.deleteMessagesBatch).mockResolvedValue(batchResult({
      deleted_message_ids: ['a1', 'u1'],
      new_active_message_id: 'a2',
    }))

    const deleted = await deleteMessages(['u1', 'a1'])

    expect(deleted).toBe(true)
    expect(deps.showConfirm).toHaveBeenCalledWith(
      "Delete 2 messages? Messages you didn't select stay in the chat. This cannot be undone.",
      expect.objectContaining({ title: 'Delete messages' }),
    )
    expect(api.deleteMessagesBatch).toHaveBeenCalledWith(CHAT_ID, ['u1', 'a1'])
    const s = useMessageGraphStore.getState()
    expect(getActivePath(s.nodes, s.activeLeafId)).toEqual(['g', 'u2', 'a2'])
    // The reroll that sat under u1 moved up beside u2: g now has two branches.
    expect(s.nodes.get('a1b')!.parentId).toBe('g')
    expect(s.nodes.get('a1b')!.message.has_siblings).toBe(true)
    expect(s.nodes.get('u2')!.message.has_siblings).toBe(true)
    expect(s.nodes.get('u2')!.message.is_fork).toBe(true)
    expectIntact()
    expect(isDeleteInFlight(CHAT_ID)).toBe(false)
  })

  it("takes the server's active message when the active tail goes", async () => {
    setup()
    vi.mocked(api.deleteMessagesBatch).mockResolvedValue(batchResult({
      deleted_message_ids: ['a2', 'u2', 'a1'],
      new_active_message_id: 'a1b',
    }))

    await deleteMessages(['a1', 'u2', 'a2'])

    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe('a1b')
    expect(getActivePath(s.nodes, s.activeLeafId)).toEqual(['g', 'u1', 'a1b'])
    // a1b is u1's only reply now.
    expect(s.nodes.get('a1b')!.message.has_siblings).toBe(false)
    expect(s.nodes.get('a1b')!.message.is_fork).toBe(false)
    expectIntact()
  })

  it('does nothing when the user cancels the confirm', async () => {
    setup({ showConfirm: vi.fn(async () => false) })
    expect(await deleteMessages(['a2'])).toBe(false)
    expect(api.deleteMessagesBatch).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().nodes.has('a2')).toBe(true)
  })

  it('refuses while a response is generating', async () => {
    const deps = setup()
    useMessageGraphStore.getState().setStreaming({ active: true, chatId: CHAT_ID })

    expect(await deleteMessages(['u1'])).toBe(false)

    expect(api.deleteMessagesBatch).not.toHaveBeenCalled()
    expect(deps.showAlert).toHaveBeenCalledWith('Cannot delete messages while a response is generating.', { type: 'warning' })
  })

  it('leaves out messages that are not stored yet', async () => {
    setup()
    useMessageGraphStore.getState().updateNodeStatus('a2', 'pending')
    vi.mocked(api.deleteMessagesBatch).mockResolvedValue(batchResult({ deleted_message_ids: ['u1'], new_active_message_id: 'a2' }))

    await deleteMessages(['u1', 'a2'], { skipConfirm: true })

    expect(api.deleteMessagesBatch).toHaveBeenCalledWith(CHAT_ID, ['u1'])
  })

  it('reloads the chat when the server no longer had some of them', async () => {
    setup()
    vi.mocked(api.deleteMessagesBatch).mockResolvedValue(batchResult({
      deleted_message_ids: ['u1'],
      missing_message_ids: ['a1'],
      new_active_message_id: 'a2',
    }))

    await deleteMessages(['u1', 'a1'], { skipConfirm: true })

    expect(api.getEncryptedMessages).toHaveBeenCalled()
  })

  it('keeps the tree and says so when the request fails', async () => {
    const deps = setup()
    vi.mocked(api.deleteMessagesBatch).mockRejectedValue(new Error('offline'))
    const before = useMessageGraphStore.getState().nodes

    expect(await deleteMessages(['u1', 'a1'], { skipConfirm: true })).toBe(false)

    expect(useMessageGraphStore.getState().nodes).toBe(before)
    expect(deps.showAlert).toHaveBeenCalledWith('Failed to delete messages. Please try again.', { type: 'error' })
    expect(isDeleteInFlight(CHAT_ID)).toBe(false)
  })
})
