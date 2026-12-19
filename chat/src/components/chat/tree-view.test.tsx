import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/stores/messageOperations', () => ({
  loadFullTree: vi.fn(async () => true),
  loadVisibleNodeContent: vi.fn(async () => undefined),
  retryFailedNodeContent: vi.fn(async () => undefined),
}))

import { loadFullTree, loadVisibleNodeContent, retryFailedNodeContent } from '@/lib/stores/messageOperations'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { TreeView } from './tree-view'
import type { ConversationActions } from './types'

const CHAT_ID = 'tree-chat'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'content' | 'sender' | 'timestamp'>): Message {
  return { chatId: CHAT_ID, ...overrides } as Message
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

// u1 → { a1 (old), a2 (active) }
function loadBranched() {
  const root = makeMessage({ id: 'u1', content: 'Hi', sender: 'user', timestamp: '2026-10-10T00:00:00.000Z' })
  const offBranch = makeMessage({
    id: 'a1', content: 'Old reply', sender: 'assistant', timestamp: '2026-10-10T00:00:01.000Z',
    parent_message_id: root.id, has_siblings: true, model: 'zai-org/GLM-5.3',
  })
  const active = makeMessage({
    id: 'a2', content: 'New reply', sender: 'assistant', timestamp: '2026-10-10T00:00:02.000Z',
    parent_message_id: root.id, has_siblings: true, is_fork: true, model: 'Qwen/Qwen3.6-27B-TEE',
  })
  useMessageGraphStore.getState().loadChat(CHAT_ID, [root, offBranch, active], active.id)
  return { root, offBranch, active }
}

describe('TreeView', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
    vi.mocked(loadFullTree).mockReset().mockResolvedValue(true)
    vi.mocked(loadVisibleNodeContent).mockClear()
    vi.mocked(retryFailedNodeContent).mockClear()
  })

  afterEach(() => {
    cleanup()
    useMessageGraphStore.getState().reset()
  })

  it('draws the active path in the colour its legend shows', async () => {
    loadBranched()

    const { container } = render(<TreeView chatId={CHAT_ID} {...actions()} />)

    const legendSwatch = screen.getByText('Active path').previousElementSibling as HTMLElement
    expect(legendSwatch).toHaveClass('bg-copper')

    // Connection lines are the curved (`C`) open paths of the tree canvas.
    const edges = [...container.querySelectorAll('path[fill="none"]')].filter((p) => / C /.test(p.getAttribute('d') ?? ''))
    expect(edges).toHaveLength(2)
    const activeEdges = edges.filter((p) => p.getAttribute('stroke-width') === '2')
    expect(activeEdges).toHaveLength(1)
    expect(activeEdges[0].getAttribute('stroke')).toContain('--rgb-copper')
    await waitFor(() => expect(loadFullTree).toHaveBeenCalledTimes(1))
  })

  it('renders a node per message and marks the active path', async () => {
    loadBranched()

    render(<TreeView chatId={CHAT_ID} {...actions()} />)

    const nodes = screen.getAllByTestId('tree-node')
    expect(nodes).toHaveLength(3)
    const active = nodes.filter((n) => n.getAttribute('data-active') === 'true').map((n) => n.getAttribute('data-message-id'))
    expect(active.sort()).toEqual(['a2', 'u1'])
    expect(screen.getByRole('button', { name: /GLM-5\.3: Old reply/ })).toBeInTheDocument()
    await waitFor(() => expect(loadFullTree).toHaveBeenCalled())
  })

  it('switches to an off-branch node from its detail panel', async () => {
    const { offBranch } = loadBranched()
    const handlers = actions()

    render(<TreeView chatId={CHAT_ID} {...handlers} />)

    fireEvent.click(screen.getByRole('button', { name: /GLM-5\.3: Old reply/ }))
    const detail = await screen.findByTestId('tree-node-detail')
    expect(detail).toHaveTextContent('Old reply')
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this branch' }))
    expect(handlers.onSwitchBranch).toHaveBeenCalledWith(offBranch.id)

    // Active-path nodes don't offer the switch; Continue works on a leaf reply.
    fireEvent.click(screen.getByRole('button', { name: /Qwen3\.6-27B: New reply/ }))
    expect(screen.queryByRole('button', { name: 'Switch to this branch' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }))
    expect(handlers.onContinue).toHaveBeenCalledWith('a2', 'api')
  })

  it('decrypts an unhydrated node when it is selected, and offers a retry when that failed', async () => {
    loadBranched()
    const skeleton = makeMessage({
      id: 'a3', content: '', sender: 'assistant', timestamp: '2026-10-10T00:00:03.000Z',
      parent_message_id: 'u1', has_siblings: true, is_fork: true, model: 'org/skeleton-model',
    })
    useMessageGraphStore.getState().addNodes([{ message: skeleton, parentId: 'u1', status: 'stored', contentLoaded: false }])

    render(<TreeView chatId={CHAT_ID} {...actions()} />)

    fireEvent.click(screen.getByRole('button', { name: /^skeleton-model/ }))
    await waitFor(() => expect(loadVisibleNodeContent).toHaveBeenCalledWith(['a3']))
    expect(screen.getByText('Decrypting…')).toBeInTheDocument()

    act(() => { useMessageGraphStore.getState().markContentFailed(['a3']) })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryFailedNodeContent).toHaveBeenCalledWith(['a3'])
  })

  it('says so when the server capped the tree', async () => {
    loadBranched()
    vi.mocked(loadFullTree).mockResolvedValue(false)

    render(<TreeView chatId={CHAT_ID} {...actions()} />)

    expect(await screen.findByTestId('tree-truncated')).toHaveTextContent(/too large/)
  })

  it('zooms in and out', () => {
    loadBranched()
    render(<TreeView chatId={CHAT_ID} {...actions()} />)
    expect(screen.getByText('100%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('125%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }))
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(screen.getByText('75%')).toBeInTheDocument()
  })
})
