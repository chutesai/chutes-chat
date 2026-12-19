import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useChatListStore } from '@/lib/stores/chatListStore'
import type { Chat } from '@/lib/types'
import { ChatSidebar, groupChatsByActivity, type ChatSidebarProps } from './chat-sidebar'

afterEach(() => cleanup())

const NOW = new Date('2026-12-17T12:00:00Z').getTime()
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString()

function renderSidebar(props: Partial<ChatSidebarProps> = {}) {
  const all: ChatSidebarProps = {
    activeChatId: null,
    userLabel: 'alice',
    onNewChat: vi.fn(),
    onOpenChat: vi.fn(),
    onRenameChat: vi.fn(),
    onDuplicateChat: vi.fn(),
    onDeleteChat: vi.fn(),
    onLoadMore: vi.fn(),
    onSignOut: vi.fn(),
    ...props,
  }
  render(<ChatSidebar {...all} />)
  return all
}

describe('groupChatsByActivity', () => {
  it('groups by recency, keeping the list order', () => {
    const chats: Chat[] = [
      { id: 'a', title: 'A', last_activity: hoursAgo(1) },
      { id: 'b', title: 'B', last_activity: hoursAgo(30) },
      { id: 'c', title: 'C', last_activity: hoursAgo(24 * 5) },
      { id: 'd', title: 'D', last_activity: hoursAgo(24 * 90) },
    ]
    const groups = groupChatsByActivity(chats, NOW)
    expect(groups.map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([
      ['Today', ['a']],
      ['Yesterday', ['b']],
      ['Previous 7 days', ['c']],
      ['Older', ['d']],
    ])
  })
})

describe('ChatSidebar', () => {
  it('lists decrypted titles and previews, and opens, renames and deletes chats', () => {
    useChatListStore.getState().setChats([
      { id: 'c1', title: 'Rust lifetimes', lastMessage: 'Borrowing rules…', last_activity: new Date().toISOString() },
      { id: 'c2', title: null, lastMessage: 'No messages yet', last_activity: new Date().toISOString() },
    ])
    useChatListStore.setState({ hasMore: false })
    const props = renderSidebar({ activeChatId: 'c1' })

    expect(screen.getByText('Rust lifetimes').closest('button')?.getAttribute('aria-current')).toBe('page')
    expect(screen.getByText('Borrowing rules…')).toBeTruthy()
    expect(screen.getByText('Untitled chat')).toBeTruthy()
    expect(screen.queryByText('No messages yet')).toBeNull()

    fireEvent.click(screen.getByText('Rust lifetimes'))
    expect(props.onOpenChat).toHaveBeenCalledWith('c1')

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Rust lifetimes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    expect(props.onRenameChat).toHaveBeenCalledWith('c1')

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Rust lifetimes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(props.onDeleteChat).toHaveBeenCalledWith('c1')

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    expect(props.onNewChat).toHaveBeenCalled()
  })

  it('offers "Load more" while the server has more chats', () => {
    useChatListStore.getState().setChats([{ id: 'c1', title: 'One', last_activity: new Date().toISOString() }])
    useChatListStore.setState({ hasMore: true })
    const props = renderSidebar()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(props.onLoadMore).toHaveBeenCalled()
  })

  it('shows the load error', () => {
    useChatListStore.getState().setError('offline')
    renderSidebar()
    expect(screen.getByRole('alert').textContent).toBe('offline')
  })
})
