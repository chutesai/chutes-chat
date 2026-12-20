import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/attachments')>()
  return { ...actual, prepareAndUploadAttachment: vi.fn() }
})
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, deleteFile: vi.fn(async () => {}) }
})

import * as api from '@/lib/api'
import { prepareAndUploadAttachment, type ReadyAttachment } from '@/lib/attachments'
import { ChatInputBar } from './chat-input-bar'

const CREDS = { userId: 'u1' }

function ready(name: string, kind: 'image' | 'text' = 'text'): ReadyAttachment {
  return { attachment: { file_id: `id-${name}`, name, mime: kind === 'image' ? 'image/png' : 'text/plain', size: 4, kind } }
}

function pick(files: File[]) {
  const input = screen.getByTestId('composer-file-input') as HTMLInputElement
  fireEvent.change(input, { target: { files } })
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => cleanup())

describe('ChatInputBar attachments', () => {
  it('encrypts and uploads a picked file, shows a chip, and sends it (text optional)', async () => {
    let finish!: (value: ReadyAttachment) => void
    vi.mocked(prepareAndUploadAttachment).mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const onSend = vi.fn(async () => true)
    render(<ChatInputBar draftKey="chat-1" onSend={onSend} onStop={vi.fn()} isStreaming={false} creds={CREDS} />)

    pick([new File(['hello'], 'notes.txt', { type: 'text/plain' })])
    const chip = await screen.findByTestId('composer-attachment')
    expect(chip).toHaveAttribute('data-status', 'processing')
    expect(chip).toHaveTextContent('Encrypting…')
    expect(prepareAndUploadAttachment).toHaveBeenCalledWith(expect.any(File), CREDS, expect.any(AbortSignal), { incognito: false })

    // Send waits for the upload to finish.
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => finish(ready('notes.txt')))
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', [ready('notes.txt').attachment]))
    await waitFor(() => expect(screen.queryByTestId('composer-attachment')).toBeNull())
    expect(api.deleteFile).not.toHaveBeenCalled()
  })

  it('removing a chip deletes the uploaded file', async () => {
    vi.mocked(prepareAndUploadAttachment).mockResolvedValue(ready('a.txt'))
    render(<ChatInputBar draftKey="chat-2" onSend={vi.fn(async () => true)} onStop={vi.fn()} isStreaming={false} creds={CREDS} />)
    pick([new File(['x'], 'a.txt', { type: 'text/plain' })])
    await waitFor(() => expect(screen.getByTestId('composer-attachment')).toHaveAttribute('data-status', 'ready'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.txt' }))
    expect(screen.queryByTestId('composer-attachment')).toBeNull()
    expect(api.deleteFile).toHaveBeenCalledWith('id-a.txt')
  })

  it('refuses unsupported files and blocks sending while a reason is given', async () => {
    const onAttachError = vi.fn()
    const onSend = vi.fn(async () => true)
    render(
      <ChatInputBar
        draftKey="chat-3" onSend={onSend} onStop={vi.fn()} isStreaming={false} creds={CREDS}
        onAttachError={onAttachError} sendBlockedReason="Text Model can't read images."
      />,
    )
    pick([new File(['x'], 'archive.zip', { type: 'application/zip' })])
    expect(onAttachError).toHaveBeenCalledWith(expect.stringMatching(/isn't supported/))
    expect(prepareAndUploadAttachment).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hi' } })
    expect(screen.getByTestId('composer-blocked')).toHaveTextContent("Text Model can't read images.")
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })

  it('a failed upload shows its error and holds the send until it is removed', async () => {
    vi.mocked(prepareAndUploadAttachment).mockRejectedValue(new Error('broken.pdf: couldn\'t read this PDF.'))
    const onSend = vi.fn(async () => true)
    render(<ChatInputBar draftKey="chat-4" onSend={onSend} onStop={vi.fn()} isStreaming={false} creds={CREDS} />)
    pick([new File(['x'], 'broken.pdf', { type: 'application/pdf' })])
    await waitFor(() => expect(screen.getByTestId('composer-attachment')).toHaveAttribute('data-status', 'error'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hi' } })
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove broken.pdf' }))
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
  })

  it('image mode only takes images', async () => {
    const onAttachError = vi.fn()
    render(<ChatInputBar draftKey="chat-5" onSend={vi.fn(async () => true)} onStop={vi.fn()} isStreaming={false} creds={CREDS} attachMode="images" onAttachError={onAttachError} />)
    pick([new File(['x'], 'a.txt', { type: 'text/plain' })])
    expect(onAttachError).toHaveBeenCalledWith(expect.stringMatching(/only takes images/))
  })

  it('the incognito composer keeps its files in memory and its text out of storage', async () => {
    let finish!: (value: ReadyAttachment) => void
    vi.mocked(prepareAndUploadAttachment).mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    localStorage.clear()
    const onSend = vi.fn(async () => true)
    render(<ChatInputBar draftKey="incognito" onSend={onSend} onStop={vi.fn()} isStreaming={false} creds={CREDS} />)
    pick([new File(['hello'], 'notes.txt', { type: 'text/plain' })])
    const chip = await screen.findByTestId('composer-attachment')
    expect(chip).toHaveTextContent('Reading…')
    expect(prepareAndUploadAttachment).toHaveBeenCalledWith(expect.any(File), CREDS, expect.any(AbortSignal), { incognito: true })
    await act(async () => finish(ready('notes.txt')))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'not kept' } })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(Object.keys(localStorage).filter((key) => key.includes('composer:'))).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('not kept', [ready('notes.txt').attachment]))
  })

  it('attaches pasted files', async () => {
    vi.mocked(prepareAndUploadAttachment).mockResolvedValue(ready('pasted.png', 'image'))
    render(<ChatInputBar draftKey="chat-6" onSend={vi.fn(async () => true)} onStop={vi.fn()} isStreaming={false} creds={CREDS} />)
    const file = new File([new Uint8Array([1])], 'pasted.png', { type: 'image/png' })
    fireEvent.paste(screen.getByRole('textbox', { name: 'Message' }), { clipboardData: { files: [file], getData: () => '' } })
    await waitFor(() => expect(screen.getByTestId('composer-attachment')).toHaveAttribute('data-status', 'ready'))
  })
})
