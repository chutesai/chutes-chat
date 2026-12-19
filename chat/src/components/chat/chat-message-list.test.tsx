import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/hooks/useSiblingLoader', () => ({
  useSiblingLoader: vi.fn(),
  useBatchSiblingLoader: vi.fn(),
}))

// jsdom has no layout, so the real virtualizer renders no rows. This one
// renders them all.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 100, size: 100, end: (index + 1) * 100, lane: 0 })),
    getTotalSize: () => count * 100,
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
    resizeItem: () => undefined,
  }),
}))

vi.mock('@/lib/stores/messageOperations', () => ({
  discardMultiModelResults: vi.fn(async () => undefined),
  dismissMultiModelResults: vi.fn(),
  selectMultiModelBranch: vi.fn(async () => undefined),
  retryFailedNodeContent: vi.fn(async () => undefined),
  loadVisibleNodeContent: vi.fn(async () => undefined),
}))

import type { ContextEvent, Message } from '@/lib/types'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { useMessageSelectionStore } from '@/lib/stores/messageSelectionStore'
import { loadVisibleNodeContent } from '@/lib/stores/messageOperations'
import { ChatMessageList, type ChatMessageListProps } from './chat-message-list'
import type { ConversationActions } from './types'

const CHAT = 'chat-list'

function msg(id: string, parent: string | null, second: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    chatId: CHAT,
    content: `text of ${id}`,
    sender: second % 2 ? 'user' : 'assistant',
    model: 'zai-org/GLM-5.3',
    timestamp: `2026-12-01T00:00:0${second}.000Z`,
    parent_message_id: parent ?? undefined,
    ...overrides,
  } as Message
}

function actions(): ConversationActions {
  return {
    onReroll: vi.fn(),
    onContinue: vi.fn(),
    onDelete: vi.fn(),
    onDeleteSiblings: vi.fn(),
    onSwitchBranch: vi.fn(),
    onViewHistory: vi.fn(),
    onFork: vi.fn(),
  }
}

function renderList(props: Partial<ChatMessageListProps> = {}) {
  const all: ChatMessageListProps = {
    chatId: CHAT,
    actions: actions(),
    editingMessageId: null,
    onStartEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onSaveEdit: vi.fn(async () => true),
    selectionMode: false,
    autoScroll: false,
    emptyState: <p>Nothing yet</p>,
    ...props,
  }
  return { ...render(<ChatMessageList {...all} />), props: all }
}

afterEach(() => cleanup())

describe('ChatMessageList', () => {
  it('renders the active branch with "You" and the model name, and the empty state', () => {
    const { unmount } = renderList()
    expect(screen.getByText('Nothing yet')).toBeTruthy()
    unmount()

    useMessageGraphStore.getState().loadChat(CHAT, [msg('u1', null, 1), msg('a1', 'u1', 2)], 'a1')
    renderList()
    const rows = document.querySelectorAll('[data-message-id]')
    expect([...rows].map((r) => r.getAttribute('data-message-id'))).toEqual(['u1', 'a1'])
    expect(within(rows[0] as HTMLElement).getByText('You')).toBeTruthy()
    expect(within(rows[1] as HTMLElement).getByText('GLM-5.3')).toBeTruthy()
    expect(screen.getByText('text of a1')).toBeTruthy()
  })

  it('lazy-loads bodies the metadata-first tree load left empty', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [msg('u1', null, 1)], 'u1')
    useMessageGraphStore.getState().addNodes([{ message: msg('a1', 'u1', 2, { content: '' }), parentId: 'u1', status: 'stored', contentLoaded: false }])
    useMessageGraphStore.getState().setActiveLeaf('a1')
    renderList()
    expect(screen.getByLabelText('Loading message')).toBeTruthy()
    return vi.waitFor(() => expect(loadVisibleNodeContent).toHaveBeenCalledWith(['a1']))
  })
})

describe('ChatMessageList selection mode', () => {
  it('offers "Select messages" in each message\'s actions', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [msg('a0', null, 0), msg('u1', 'a0', 1)], 'u1')
    const onStartSelection = vi.fn()
    renderList({ onStartSelection })

    const moreButtons = screen.getAllByRole('button', { name: 'More actions' })
    expect(moreButtons).toHaveLength(2)
    fireEvent.click(moreButtons[1])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select messages' }))
    expect(onStartSelection).toHaveBeenCalledWith('u1')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('turns rows into checkboxes, hides message actions, and shift-selects ranges', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg('a0', null, 0), msg('u1', 'a0', 1), msg('a1', 'u1', 2), msg('u2', 'a1', 3),
    ], 'u2')
    useMessageSelectionStore.getState().start(CHAT, 'a0')
    renderList({ selectionMode: true, onStartSelection: vi.fn() })

    expect(screen.queryAllByRole('button', { name: 'More actions' })).toHaveLength(0)
    expect(screen.queryAllByRole('button', { name: 'Copy message' })).toHaveLength(0)
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes).toHaveLength(4)
    expect(boxes.map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false'])

    act(() => { fireEvent.click(boxes[1]) })
    expect([...useMessageSelectionStore.getState().selectedIds].sort()).toEqual(['a0', 'u1'])

    act(() => { fireEvent.click(boxes[3], { shiftKey: true }) })
    expect([...useMessageSelectionStore.getState().selectedIds].sort()).toEqual(['a0', 'a1', 'u1', 'u2'])

    act(() => { fireEvent.click(boxes[0]) })
    expect(screen.getAllByRole('checkbox')[0].getAttribute('aria-checked')).toBe('false')
  })
})

const TRIM_EVENT: ContextEvent = { original_tokens: 240911, final_tokens: 61060, trimmed: true, summary_used: false, strategy: 'remove_oldest' }
const SUMMARY_EVENT: ContextEvent = { original_tokens: 240911, final_tokens: 61060, trimmed: false, summary_used: true, strategy: 'summarize' }
const TRIM_TEXT = 'Messages trimmed (240911 tokens -> 61060 tokens).'
const SUMMARY_TEXT = 'Chat messages summarized (240911 tokens -> 61060 tokens).'

function seed(event: ContextEvent) {
  useMessageGraphStore.getState().loadChat(CHAT, [
    msg('a0', null, 0),
    msg('u1', 'a0', 1),
    msg('a2', 'u1', 2, { context_event: event }),
  ], 'a2')
}

describe('ChatMessageList trim notices', () => {
  it('shows the trim notice by default and opens the context details from it', () => {
    seed(TRIM_EVENT)
    const onContextEventClick = vi.fn()
    renderList({ onContextEventClick })
    fireEvent.click(screen.getByText(TRIM_TEXT))
    expect(onContextEventClick).toHaveBeenCalled()
  })

  it('hides the trim notice when hide_trim_notices is on', () => {
    seed(TRIM_EVENT)
    renderList({ hideTrimNotices: true })
    expect(screen.queryByText(TRIM_TEXT)).toBeNull()
  })

  it('keeps summary notices with hide_trim_notices on', () => {
    seed(SUMMARY_EVENT)
    renderList({ hideTrimNotices: true })
    expect(screen.getByText(SUMMARY_TEXT)).toBeTruthy()
  })

  it('shows only the newest context notice on the path (no duplicate summarized badges)', () => {
    const newer: ContextEvent = { ...SUMMARY_EVENT, original_tokens: 300000, final_tokens: 70000 }
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg('u1', null, 1),
      msg('a1', 'u1', 2, { context_event: SUMMARY_EVENT }),
      msg('u2', 'a1', 3),
      msg('a2', 'u2', 4, { context_event: newer }),
      msg('u3', 'a2', 5),
      msg('a3', 'u3', 6),
    ], 'a3')
    renderList()
    expect(screen.getAllByTestId('context-notice')).toHaveLength(1)
    expect(screen.getByText('Chat messages summarized (300000 tokens -> 70000 tokens).')).toBeTruthy()
    expect(screen.queryByText(SUMMARY_TEXT)).toBeNull()
  })
})
