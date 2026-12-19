import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('@/lib/hooks/useSiblingLoader', () => ({
  useBatchSiblingLoader: vi.fn(),
}))

vi.mock('@/lib/stores/messageOperations', () => ({
  loadVisibleNodeContent: vi.fn(async () => undefined),
  retryFailedNodeContent: vi.fn(async () => undefined),
  selectMultiModelBranch: vi.fn(async () => undefined),
  dismissMultiModelResults: vi.fn(),
  discardMultiModelResults: vi.fn(async () => undefined),
}))

import { useBatchSiblingLoader } from '@/lib/hooks/useSiblingLoader'
import { loadVisibleNodeContent, retryFailedNodeContent, selectMultiModelBranch } from '@/lib/stores/messageOperations'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { buildVisibleFocusedBranchUpdates, FlowView } from './flow-view'
import type { ConversationActions } from './types'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

function actions(overrides: Partial<ConversationActions> = {}): ConversationActions {
  return {
    onReroll: vi.fn(async () => undefined),
    onContinue: vi.fn(async () => undefined),
    onDelete: vi.fn(async () => undefined),
    onDeleteSiblings: vi.fn(async () => undefined),
    onSwitchBranch: vi.fn(async () => undefined),
    onViewHistory: vi.fn(),
    onFork: vi.fn(async () => undefined),
    ...overrides,
  }
}

function loadBranchedChat(chatId: string) {
  const root = makeMessage({ id: 'root-user', chatId, content: 'Prompt', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
  const a = makeMessage({
    id: 'assistant-a', chatId, content: 'Reply A', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z',
    parent_message_id: root.id, has_siblings: true, model: 'zai-org/GLM-5.3',
  })
  const b = makeMessage({
    id: 'assistant-b', chatId, content: 'Reply B', sender: 'assistant', timestamp: '2026-03-10T00:00:03.000Z',
    parent_message_id: root.id, has_siblings: true, is_fork: true, model: 'Qwen/Qwen3.6-27B-TEE',
  })
  useMessageGraphStore.getState().loadChat(chatId, [root, a, b], b.id)
  return { root, a, b }
}

describe('FlowView', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
    vi.mocked(loadVisibleNodeContent).mockClear()
    vi.mocked(useBatchSiblingLoader).mockClear()
  })

  afterEach(() => {
    cleanup()
    useMessageGraphStore.getState().reset()
  })

  it('counts the branches at a point and tracks the focused branch for every sibling', async () => {
    const chatId = 'flow-branches'
    const { a, b } = loadBranchedChat(chatId)

    render(<FlowView chatId={chatId} {...actions()} />)

    await waitFor(() => {
      expect(screen.getByTestId('branch-count')).toHaveTextContent('2 Branches')
    })
    await waitFor(() => {
      const focused = useMessageGraphStore.getState().focusedBranches
      expect(focused.get(a.id)).toBe(1)
      expect(focused.get(b.id)).toBe(1)
    })
    // Both assistant cards plus the active node offer Continue.
    expect(screen.getAllByTitle('Continue response').length).toBeGreaterThanOrEqual(2)
  })

  it('builds focus updates for every sibling on the active path', () => {
    const { a, b } = loadBranchedChat('flow-focus-updates')
    const updates = buildVisibleFocusedBranchUpdates(useMessageGraphStore.getState().nodes, b.id)
    expect(updates.get(a.id)).toEqual({ activeIndex: 1, siblingCount: 2 })
    expect(updates.get(b.id)).toEqual({ activeIndex: 1, siblingCount: 2 })
    expect(updates.has('root-user')).toBe(false)
  })

  it('shows generate-response actions on user branch cards', async () => {
    const chatId = 'flow-user-branches'
    const userA = makeMessage({ id: 'user-a', chatId, content: 'User branch A', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z', has_siblings: true })
    const userB = makeMessage({ id: 'user-b', chatId, content: 'User branch B', sender: 'user', timestamp: '2026-03-10T00:00:01.000Z', has_siblings: true, is_fork: true })
    useMessageGraphStore.getState().loadChat(chatId, [userA, userB], userB.id)
    const handlers = actions()

    render(<FlowView chatId={chatId} {...handlers} />)

    await waitFor(() => {
      expect(screen.getByTestId('branch-count')).toHaveTextContent('2 Branches')
    })
    const generate = screen.getAllByTitle('Generate response')
    expect(generate.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(generate[0])
    expect(handlers.onReroll).toHaveBeenCalledWith(userA.id)
  })

  it('switches branch when an inactive card is clicked', async () => {
    const chatId = 'flow-switch'
    const { a } = loadBranchedChat(chatId)
    const handlers = actions()

    render(<FlowView chatId={chatId} {...handlers} />)

    fireEvent.click(screen.getByRole('button', { name: 'Switch to branch 1' }))
    expect(handlers.onSwitchBranch).toHaveBeenCalledWith(a.id)
    // The active card can't be "switched to".
    expect(screen.getByRole('button', { name: 'Current branch 2' })).toBeDisabled()
  })

  it('labels assistant messages with the model and user messages with "You"', () => {
    const chatId = 'flow-labels'
    loadBranchedChat(chatId)

    render(<FlowView chatId={chatId} {...actions()} />)

    expect(screen.getAllByText('Qwen3.6-27B').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('GLM-5.3').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('You').length).toBeGreaterThanOrEqual(1)
  })

  it('renders the active message while sibling hydration is pending', () => {
    const chatId = 'flow-pending-siblings'
    const root = makeMessage({ id: 'root', chatId, content: 'Prompt', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const assistant = makeMessage({
      id: 'assistant-with-branches', chatId, content: 'Active branch content', sender: 'assistant',
      timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id, has_siblings: true,
    })
    useMessageGraphStore.getState().loadChat(chatId, [root, assistant], assistant.id)

    render(<FlowView chatId={chatId} {...actions()} />)

    expect(screen.getByText('Active branch content')).toBeInTheDocument()
    expect(screen.queryByText('Loading branches...')).not.toBeInTheDocument()
    expect(useBatchSiblingLoader).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: assistant.id })]),
      chatId,
    )
  })

  it('invokes continue from the regular flow node menu', async () => {
    const chatId = 'flow-continue-menu'
    const root = makeMessage({ id: 'flow-user', chatId, content: 'Prompt', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const assistant = makeMessage({
      id: 'flow-assistant', chatId, content: 'Assistant response', sender: 'assistant',
      timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id,
    })
    useMessageGraphStore.getState().loadChat(chatId, [root, assistant], assistant.id)
    const handlers = actions()

    render(<FlowView chatId={chatId} {...handlers} />)

    fireEvent.click(screen.getByTitle('Continue response'))
    fireEvent.click(await screen.findByText('Continue (API)'))

    await waitFor(() => {
      expect(handlers.onContinue).toHaveBeenCalledWith(assistant.id, 'api')
    })
  })

  it('does not offer Continue on an assistant message that has replies', () => {
    const chatId = 'flow-no-mid-continue'
    const root = makeMessage({ id: 'u1', chatId, content: 'Prompt', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a1 = makeMessage({ id: 'a1', chatId, content: 'First', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u1' })
    const u2 = makeMessage({ id: 'u2', chatId, content: 'Follow up', sender: 'user', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: 'a1' })
    useMessageGraphStore.getState().loadChat(chatId, [root, a1, u2], u2.id)

    render(<FlowView chatId={chatId} {...actions()} />)

    expect(screen.queryByTitle('Continue response')).toBeNull()
  })

  it('lazy-loads skeleton nodes and offers a retry when the load failed', async () => {
    const chatId = 'flow-lazy'
    const root = makeMessage({ id: 'lazy-root', chatId, content: '', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [], null)
    useMessageGraphStore.getState().addNodes([{ message: root, parentId: null, status: 'stored', contentLoaded: false }])
    useMessageGraphStore.getState().setActiveLeaf(root.id)

    render(<FlowView chatId={chatId} {...actions()} />)

    await waitFor(() => expect(loadVisibleNodeContent).toHaveBeenCalledWith([root.id]))
    expect(screen.getByText('Loading…')).toBeInTheDocument()

    act(() => { useMessageGraphStore.getState().markContentFailed([root.id]) })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryFailedNodeContent).toHaveBeenCalledWith([root.id])
  })

  it('windows long chats to the newest messages with a "Load older" button', () => {
    const chatId = 'flow-window'
    const messages: Message[] = []
    for (let i = 0; i < 65; i += 1) {
      messages.push(makeMessage({
        id: `m${i}`, chatId, content: `message number ${i}`, sender: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: new Date(Date.UTC(2026, 2, 10, 0, 0, i)).toISOString(), parent_message_id: i === 0 ? undefined : `m${i - 1}`,
      }))
    }
    useMessageGraphStore.getState().loadChat(chatId, messages, 'm64')

    render(<FlowView chatId={chatId} {...actions()} />)

    expect(screen.getAllByTestId('flow-node')).toHaveLength(60)
    expect(screen.queryByText('message number 0')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Load older \(5 more\)/ }))
    expect(screen.getAllByTestId('flow-node')).toHaveLength(65)
    expect(screen.getByText('message number 0')).toBeInTheDocument()
  })

  it('renders multi-model results inside the flow and picks one', async () => {
    const chatId = 'flow-multi-model'
    const root = makeMessage({ id: 'mm-user', chatId, content: 'Compare', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id)
    useMessageGraphStore.getState().setMultiModel({
      showResults: true,
      results: new Map([
        ['primary', { content: 'From model A', modelId: 'org/model-a', messageId: 'ma', parentMessageId: root.id }],
        ['secondary-0-0', { content: 'From model B', modelId: 'org/model-b', messageId: 'mb', parentMessageId: root.id }],
      ]),
    })

    render(<FlowView chatId={chatId} {...actions()} />)

    expect(screen.getByTestId('multi-model-panel')).toBeInTheDocument()
    expect(screen.getByText('From model A')).toBeInTheDocument()
    expect(screen.getByText('From model B')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /Use this reply/ })[1])
    await waitFor(() => expect(selectMultiModelBranch).toHaveBeenCalledWith('secondary-0-0'))
  })
})
