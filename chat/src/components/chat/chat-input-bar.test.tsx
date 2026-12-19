import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatInputBar } from './chat-input-bar'
import { draftStorageKey } from '@/lib/hooks/useDraftState'

afterEach(() => cleanup())

function setup(props: Partial<React.ComponentProps<typeof ChatInputBar>> = {}) {
  const onSend = vi.fn(async () => true)
  const onStop = vi.fn()
  render(<ChatInputBar draftKey="chat-1" onSend={onSend} onStop={onStop} isStreaming={false} {...props} />)
  return { onSend, onStop, box: screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement }
}

describe('ChatInputBar', () => {
  it('sends on Enter, keeps Shift+Enter for a newline, and clears the box', async () => {
    const { onSend, box } = setup()
    fireEvent.change(box, { target: { value: 'Hello there' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Hello there'))
    await waitFor(() => expect(box.value).toBe(''))
  })

  it('puts the text back when the send did not go out', async () => {
    const { box } = setup({ onSend: vi.fn(async () => false) })
    fireEvent.change(box, { target: { value: 'Keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(box.value).toBe('Keep me'))
  })

  it("doesn't put the text into another chat's box when the user switched chats mid-send", async () => {
    let finish: (ok: boolean) => void = () => {}
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    const { rerender } = render(<ChatInputBar draftKey="chat-a" onSend={onSend} onStop={vi.fn()} isStreaming={false} />)
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Sent from A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Sent from A'))
    rerender(<ChatInputBar draftKey="chat-b" onSend={onSend} onStop={vi.fn()} isStreaming={false} />)
    finish(false)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled())
    expect(box.value).toBe('')
    expect(localStorage.getItem('chutes_chat_draft_composer:chat-b')).toBeNull()
  })

  it('restores into the chat a first message created (the new-chat box becomes that chat)', async () => {
    let finish: (ok: boolean) => void = () => {}
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    const { rerender } = render(<ChatInputBar draftKey="new" onSend={onSend} onStop={vi.fn()} isStreaming={false} />)
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'First message' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onSend).toHaveBeenCalled())
    rerender(<ChatInputBar draftKey="created-chat" onSend={onSend} onStop={vi.fn()} isStreaming={false} />)
    finish(false)
    await waitFor(() => expect(box.value).toBe('First message'))
  })

  it('sends with Ctrl+Enter when Enter-to-send is off', async () => {
    const { onSend, box } = setup({ enterToSend: false })
    fireEvent.change(box, { target: { value: 'Multi' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Multi'))
  })

  it('shows Stop while a reply streams', () => {
    const { onStop } = setup({ isStreaming: true })
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    expect(onStop).toHaveBeenCalled()
  })

  it('keeps the draft on this device only, per chat', async () => {
    const { box } = setup()
    fireEvent.change(box, { target: { value: 'Unsent draft' } })
    await waitFor(() => expect(localStorage.getItem(draftStorageKey('composer:chat-1'))).toContain('Unsent draft'))
  })

  it('does not send blank text or while disabled', () => {
    const { onSend, box } = setup({ disabled: true, disabledReason: 'Loading models…' })
    expect(box.placeholder).toBe('Loading models…')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
  })
})
