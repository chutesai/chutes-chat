import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Message } from '@/lib/types'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { useMessageSelectionStore } from '@/lib/stores/messageSelectionStore'
import { MessageSelectionBar } from './message-selection-bar'

const CHAT_ID = 'chat-selection-bar'

function msg(id: string, second: number, parent?: string, extra?: Partial<Message>): Message {
  return {
    id,
    chatId: CHAT_ID,
    content: id,
    sender: second % 2 ? 'user' : 'assistant',
    timestamp: `2026-12-01T00:00:0${second}.000Z`,
    parent_message_id: parent,
    ...extra,
  } as Message
}

// g -> u1 -> a1 (active), with a reroll a1b off screen.
function load() {
  useMessageGraphStore.getState().loadChat(CHAT_ID, [
    msg('g', 0),
    msg('u1', 1, 'g'),
    msg('a1b', 2, 'u1'),
    msg('a1', 4, 'u1'),
  ], 'a1')
}

describe('MessageSelectionBar', () => {
  it('deletes only the selected rows on screen, in display order, then leaves selection mode', async () => {
    load()
    const selection = useMessageSelectionStore.getState()
    selection.start(CHAT_ID, 'a1')
    selection.toggle('g')
    // Selected earlier on another branch: not on screen, so not deleted.
    selection.toggle('a1b')
    const onDelete = vi.fn(async () => true)

    render(<MessageSelectionBar onDelete={onDelete} />)

    expect(screen.getByText('2 selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }))

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(['g', 'a1']))
    await waitFor(() => expect(useMessageSelectionStore.getState().chatId).toBeNull())
  })

  it('stays in selection mode when nothing was deleted', async () => {
    load()
    useMessageSelectionStore.getState().start(CHAT_ID, 'u1')
    const onDelete = vi.fn(async () => false)

    render(<MessageSelectionBar onDelete={onDelete} />)
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }))

    await waitFor(() => expect(onDelete).toHaveBeenCalled())
    expect(useMessageSelectionStore.getState().chatId).toBe(CHAT_ID)
  })

  it('selects every row on screen, clears, and cancels', () => {
    load()
    useMessageSelectionStore.getState().start(CHAT_ID)

    render(<MessageSelectionBar onDelete={vi.fn(async () => true)} />)
    const deleteButton = screen.getByRole('button', { name: /Delete/ }) as HTMLButtonElement
    expect(deleteButton.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect([...useMessageSelectionStore.getState().selectedIds].sort()).toEqual(['a1', 'g', 'u1'])
    expect(screen.getByText('3 selected')).toBeTruthy()
    expect(deleteButton.disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText('0 selected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }))
    expect(useMessageSelectionStore.getState().chatId).toBeNull()
  })

  it('can not delete while a response is generating', () => {
    load()
    useMessageSelectionStore.getState().start(CHAT_ID, 'u1')
    render(<MessageSelectionBar onDelete={vi.fn(async () => true)} />)

    act(() => { useMessageGraphStore.getState().setStreaming({ active: true, chatId: CHAT_ID }) })

    expect((screen.getByRole('button', { name: /Delete/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('messageSelectionStore', () => {
  it('shift-selects the run between the last toggled row and this one', () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    const selection = useMessageSelectionStore.getState()
    selection.start('chat', 'b')
    useMessageSelectionStore.getState().selectRange(ids, 'd')
    expect([...useMessageSelectionStore.getState().selectedIds].sort()).toEqual(['b', 'c', 'd'])

    // Without an anchor on screen it's a plain toggle.
    useMessageSelectionStore.getState().start('chat')
    useMessageSelectionStore.getState().selectRange(ids, 'e')
    expect([...useMessageSelectionStore.getState().selectedIds]).toEqual(['e'])
  })
})
