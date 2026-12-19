import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/hooks/useSiblingLoader', () => ({
  useSiblingLoader: vi.fn(),
}))

import type { Message } from '@/lib/types'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { ChatMessage, type ChatMessageProps } from './chat-message'
import type { ConversationActions } from './types'

const CHAT = 'chat-message'

function msg(overrides: Partial<Message> & Pick<Message, 'id' | 'sender' | 'content'>): Message {
  return { chatId: CHAT, timestamp: '2026-10-10T00:00:00.000Z', ...overrides } as Message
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

function renderMessage(id: string, props: Partial<ChatMessageProps> = {}) {
  const all: ChatMessageProps = {
    messageId: id,
    actions: actions(),
    orderedIds: [id],
    isEditing: false,
    onStartEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onSaveEdit: vi.fn(async () => true),
    selectionMode: false,
    ...props,
  }
  render(<ChatMessage {...all} />)
  return all
}

afterEach(() => cleanup())

describe('ChatMessage body', () => {
  // Italic glyphs ink past their advance, so any box that clips the text
  // must leave a gutter beyond it.
  it('is never clipped flush with the text edge', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [msg({ id: 'm1', sender: 'assistant', content: '*said she would hold*' })], 'm1')
    renderMessage('m1')

    const text = screen.getByText('said she would hold')
    const bubble = text.closest('.group\\/msgbubble')
    expect(bubble).not.toBeNull()
    const flushClips: string[] = []
    for (let el = text.parentElement; el && el !== bubble; el = el.parentElement) {
      const classes = el.className.split(/\s+/)
      if (classes.includes('overflow-hidden') && !classes.some((c) => /^px-/.test(c))) flushClips.push(el.className)
    }
    expect(flushClips).toEqual([])
  })

  it('labels a reply with its model and folds reasoning into a collapsible panel', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({ id: 'a1', sender: 'assistant', content: '<think>Let me plan.</think>The answer is **42**.', model: 'deepseek-ai/DeepSeek-V3.2' }),
    ], 'a1')
    renderMessage('a1')

    expect(screen.getByText('DeepSeek-V3.2')).toBeTruthy()
    expect(screen.getByText('42').tagName).toBe('STRONG')
    expect(screen.queryByText('Let me plan.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Reasoning/ }))
    expect(screen.getByText('Let me plan.')).toBeTruthy()
  })

  it('renders GFM tables, math and highlighted code with a copy button', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({
        id: 'a1',
        sender: 'assistant',
        content: '| a | b |\n|---|---|\n| 1 | 2 |\n\nEuler: $e^{i\\pi}+1=0$\n\n```ts\nconst x = 1\n```',
      }),
    ], 'a1')
    renderMessage('a1')

    expect(screen.getByRole('table')).toBeTruthy()
    expect(document.querySelector('.katex')).not.toBeNull()
    const block = screen.getByTestId('code-block')
    expect(block.textContent).toContain('ts')
    expect(block.querySelector('.hljs-keyword')?.textContent).toBe('const')
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('const x = 1'))
  })

  it('never renders raw HTML or remote images', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({ id: 'a1', sender: 'assistant', content: '<img src="https://untrusted.example/x.png"> ![pic](https://untrusted.example/y.png)' }),
    ], 'a1')
    renderMessage('a1')
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: 'Image: pic' }).getAttribute('href')).toBe('https://untrusted.example/y.png')
  })

  it('offers reroll, continue and fork for a stored reply without replies', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({ id: 'u1', sender: 'user', content: 'Hi' }),
      msg({ id: 'a1', sender: 'assistant', content: 'Hello', parent_message_id: 'u1' }),
    ], 'a1')
    const props = renderMessage('a1')

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate response' }))
    expect(props.actions.onReroll).toHaveBeenCalledWith('a1')
    fireEvent.click(screen.getByRole('button', { name: 'Continue response' }))
    expect(props.actions.onContinue).toHaveBeenCalledWith('a1', 'api')
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fork from here' }))
    expect(props.actions.onFork).toHaveBeenCalledWith('a1')
  })

  it('has no continue on a reply that already has replies, and "Generate response" on user messages', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({ id: 'u1', sender: 'user', content: 'Hi' }),
      msg({ id: 'a1', sender: 'assistant', content: 'Hello', parent_message_id: 'u1' }),
      msg({ id: 'u2', sender: 'user', content: 'More', parent_message_id: 'a1' }),
    ], 'u2')
    renderMessage('a1')
    expect(screen.queryByRole('button', { name: 'Continue response' })).toBeNull()
    cleanup()
    const props = renderMessage('u2')
    fireEvent.click(screen.getByRole('button', { name: 'Generate response' }))
    expect(props.actions.onReroll).toHaveBeenCalledWith('u2')
  })

  it('switches versions with the navigator', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [
      msg({ id: 'u1', sender: 'user', content: 'Hi' }),
      msg({ id: 'a1', sender: 'assistant', content: 'One', parent_message_id: 'u1', has_siblings: true, timestamp: '2026-10-10T00:00:01.000Z' }),
      msg({ id: 'a2', sender: 'assistant', content: 'Two', parent_message_id: 'u1', has_siblings: true, is_fork: true, timestamp: '2026-10-10T00:00:02.000Z' }),
    ], 'a2')
    const props = renderMessage('a2')
    expect(screen.getByTestId('branch-navigator').textContent).toContain('2 / 2')
    fireEvent.click(screen.getByRole('button', { name: 'Previous version' }))
    expect(props.actions.onSwitchBranch).toHaveBeenCalledWith('a1')
  })

  it('edits in place, as a branch, or as a branch with a new reply', async () => {
    useMessageGraphStore.getState().loadChat(CHAT, [msg({ id: 'u1', sender: 'user', content: 'Original' })], 'u1')
    const props = renderMessage('u1', { isEditing: true })
    const box = screen.getByRole('textbox', { name: 'Edit message' })
    fireEvent.change(box, { target: { value: 'Changed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and regenerate' }))
    await waitFor(() => expect(props.onSaveEdit).toHaveBeenCalledWith('u1', 'Changed', 'branch-regenerate'))
    // A saved edit clears its draft back to the original text.
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Edit message' }) as HTMLTextAreaElement).value).toBe('Original'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit message' }), { target: { value: 'Again' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save as new branch' }))
    await waitFor(() => expect(props.onSaveEdit).toHaveBeenCalledWith('u1', 'Again', 'branch'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit message' }), { target: { value: 'In place' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(props.onSaveEdit).toHaveBeenCalledWith('u1', 'In place', 'inplace'))
  })

  it('shows a retry when a lazy-loaded body failed', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [], null)
    useMessageGraphStore.getState().addNodes([{ message: msg({ id: 'a1', sender: 'assistant', content: '' }), parentId: null, status: 'stored', contentLoaded: false }])
    useMessageGraphStore.getState().markContentFailed(['a1'])
    const onRetryContent = vi.fn()
    renderMessage('a1', { onRetryContent })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryContent).toHaveBeenCalledWith('a1')
  })

  it('shows a typing indicator while a reply streams with no text yet', () => {
    useMessageGraphStore.getState().loadChat(CHAT, [msg({ id: 'a1', sender: 'assistant', content: '' })], 'a1')
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(['a1']), abortController: new AbortController() })
    renderMessage('a1')
    expect(screen.getByTestId('typing-indicator')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Regenerate response' })).toBeNull()
  })
})
