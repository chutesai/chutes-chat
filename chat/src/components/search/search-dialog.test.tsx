import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    activateReroll: vi.fn(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: 'b2' })),
  }
})

import * as api from '@/lib/api'
import { EncryptionService } from '@/lib/encryption'
import { clearLocalSearchData, getLocalSearchIndex, startLocalSearch, stopLocalSearch } from '@/lib/search/search-controller'
import { useChatListStore } from '@/lib/stores/chatListStore'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { initMessageOperations, revealMessage } from '@/lib/stores/messageOperations'
import type { Message } from '@/lib/types'
import { SearchDialog } from './search-dialog'

const USER = 'user-1'

beforeEach(async () => {
  await clearLocalSearchData()
  EncryptionService.cacheDek(USER, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
})

afterEach(() => {
  cleanup()
  stopLocalSearch({ discard: true })
  EncryptionService.clearCachedDek()
})

describe('SearchDialog', () => {
  it('shows highlighted snippets and opens the chosen result', async () => {
    useChatListStore.getState().setChats([{ id: 'c1', title: 'Trip planning' }])
    await startLocalSearch({ userId: USER }, { backfill: false, syncDelayMs: 0 })
    getLocalSearchIndex()!.upsertMessages('c1', [
      { id: 'm1', chatId: 'c1', content: 'Book the ferry to Naxos on Friday morning', sender: 'user', timestamp: '2026-12-01T00:00:00Z' },
      { id: 'm2', chatId: 'c1', content: 'The ferry leaves at 7:30.', sender: 'assistant', model: 'org/Model-X', timestamp: '2026-12-01T00:00:01Z' },
    ] as Message[])
    const onOpenResult = vi.fn()
    const onClose = vi.fn()
    render(<SearchDialog open onClose={onClose} onOpenResult={onOpenResult} />)

    fireEvent.change(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value: 'naxos' } })
    const result = await screen.findByTestId('search-result')
    expect(result).toHaveTextContent('Trip planning')
    const marks = within(screen.getByTestId('search-snippet')).getAllByText(/naxos/i)
    expect(marks[0].tagName).toBe('MARK')

    fireEvent.change(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value: 'ferry' } })
    await waitFor(() => expect(screen.getAllByTestId('search-result')).toHaveLength(2))
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search chats' }), { key: 'ArrowDown' })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search chats' }), { key: 'Enter' })
    expect(onOpenResult).toHaveBeenCalledTimes(1)
    expect(onOpenResult.mock.calls[0][0].chatId).toBe('c1')
    expect(['m1', 'm2']).toContain(onOpenResult.mock.calls[0][0].messageId)
    expect(onClose).toHaveBeenCalled()
  })
})

describe('revealMessage (opening a result)', () => {
  function setupGraph() {
    initMessageOperations({
      getCredentials: () => ({ userId: USER }),
      getModel: () => 'm', getModelParams: () => ({}), getAdjustedParams: () => new Set(),
      getReasoningEnabled: () => false, getStripReasoningFromHistory: () => true,
      showAlert: vi.fn(), showConfirm: vi.fn(async () => true), showChoice: vi.fn(async () => null),
    })
    const graph = useMessageGraphStore.getState()
    graph.setCurrentChat({ id: 'c1', title: 'T' })
    const m = (id: string, parent: string | undefined, s: number, sender: 'user' | 'assistant'): Message =>
      ({ id, chatId: 'c1', content: id, sender, parent_message_id: parent, timestamp: `2026-01-01T00:00:0${s}.000Z` })
    graph.loadChat('c1', [m('u1', undefined, 0, 'user'), m('a1', 'u1', 1, 'assistant'), m('b1', 'u1', 2, 'assistant'), m('b2', 'b1', 3, 'user')], 'a1')
  }

  it('scrolls to a message on the active path without switching branches', async () => {
    setupGraph()
    expect(await revealMessage('a1')).toBe(true)
    expect(api.activateReroll).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().scrollTarget?.messageId).toBe('a1')
  })

  it('switches to the branch holding an off-path message first', async () => {
    setupGraph()
    expect(await revealMessage('b1')).toBe(true)
    expect(api.activateReroll).toHaveBeenCalledWith('b1')
    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe('b2')
    expect(s.scrollTarget?.messageId).toBe('b1')
  })
})
