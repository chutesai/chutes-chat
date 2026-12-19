import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('@/lib/stores/messageOperations', () => ({
  loadSiblings: vi.fn(async () => undefined),
  switchBranch: vi.fn(async () => undefined),
}))

import { loadSiblings, switchBranch } from '@/lib/stores/messageOperations'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { RerollHistoryModal } from './reroll-history-modal'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

const chatId = 'chat-history'
const user = makeMessage({ id: 'user-1', chatId, content: 'Hi', sender: 'user', timestamp: '2026-10-01T00:00:00.000Z' })
const replyA = makeMessage({
  id: 'reply-a', chatId, content: 'Reply A', sender: 'assistant', timestamp: '2026-10-01T00:00:02.000Z',
  parent_message_id: user.id, has_siblings: true, model: 'zai-org/GLM-5.3',
})
const replyB = makeMessage({
  id: 'reply-b', chatId, content: '<think>plan</think>Reply B', sender: 'assistant', timestamp: '2026-10-01T00:00:03.000Z',
  parent_message_id: user.id, has_siblings: true, is_fork: true, model: 'Qwen/Qwen3.6-27B-TEE',
})

describe('RerollHistoryModal', () => {
  beforeEach(() => {
    vi.mocked(loadSiblings).mockClear()
    vi.mocked(switchBranch).mockClear()
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    cleanup()
  })

  it('lists every version with its model, marks the current one, and strips reasoning from previews', () => {
    useMessageGraphStore.getState().loadChat(chatId, [user, replyA, replyB], replyB.id)

    render(<RerollHistoryModal messageId={replyB.id} isOpen onClose={() => {}} />)

    expect(screen.getByText('2 versions at this point. Select one to switch branches.')).toBeTruthy()
    expect(screen.getByText('Reply A')).toBeTruthy()
    expect(screen.getByText('Reply B')).toBeTruthy()
    expect(screen.queryByText(/plan/)).toBeNull()
    expect(screen.getByText('GLM-5.3')).toBeTruthy()
    expect(screen.getByText('Current')).toBeTruthy()
    // Both versions are already in the graph; nothing to fetch.
    expect(loadSiblings).not.toHaveBeenCalled()
  })

  it('fetches the versions when only one is loaded', () => {
    useMessageGraphStore.getState().loadChat(chatId, [user, replyB], replyB.id)

    render(<RerollHistoryModal messageId={replyB.id} isOpen onClose={() => {}} />)

    expect(loadSiblings).toHaveBeenCalledWith(replyB.id)
  })

  it('switches to another version and closes', async () => {
    useMessageGraphStore.getState().loadChat(chatId, [user, replyA, replyB], replyB.id)
    const onClose = vi.fn()

    render(<RerollHistoryModal messageId={replyB.id} isOpen onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: /Switch to this branch/ }))

    await waitFor(() => expect(switchBranch).toHaveBeenCalledWith(replyA.id))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })
})
