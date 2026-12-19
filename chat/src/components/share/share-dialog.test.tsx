import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import { readShareKeyFromHash } from '@/lib/share-crypto'
import { installFakeShareBackend, type FakeShareBackend } from '@/lib/testing/fake-share-backend'
import { encryptMessageContent, encryptText } from '@/lib/utils/encryptionHelper'
import { DialogProvider } from '../dialogs'
import { ShareDialog } from './share-dialog'
import { SharedLinksList } from './shared-links-list'

const OWNER = { userId: 'owner' }
let backend: FakeShareBackend

beforeEach(async () => {
  backend = installFakeShareBackend({ 'token-owner': 'owner' })
  backend.signIn('token-owner')
  EncryptionService.cacheDek('owner', await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  EncryptionService.clearCachedDek()
})

async function chatWithMessages() {
  const chat = await api.createChat({})
  const title = await encryptText('Recipes', OWNER, Aad.title(chat.id))
  await api.updateChatTitle(chat.id, { title_encrypted: title.encryptedContent, title_iv: title.iv, title_enc_version: 3 })
  const ids: string[] = []
  let parent: string | undefined
  for (const [sender, text] of [['user', 'hello'], ['assistant', 'hi'], ['user', 'more']] as const) {
    const clientId = crypto.randomUUID()
    const encrypted = await encryptMessageContent(text, {}, OWNER, { chatId: chat.id, messageId: clientId })
    parent = (await api.storeMessage({ chatId: chat.id, sender, encryptedContent: encrypted.encryptedContent, iv: encrypted.iv, salt: '', enc_version: 3, parent_message_id: parent, client_id: clientId })).id
    ids.push(parent)
  }
  return { chat, ids }
}

describe('ShareDialog', () => {
  it('creates a link up to the chosen message with an expiry, then lists and revokes it', async () => {
    const { chat, ids } = await chatWithMessages()
    render(
      <DialogProvider>
        <ShareDialog open onClose={() => {}} chatId={chat.id} messageId={ids[1]} creds={OWNER} />
      </DialogProvider>,
    )
    expect(await screen.findByTestId('shared-links-empty')).toBeInTheDocument()
    expect(screen.getByLabelText('This branch, up to this message')).toBeChecked()
    fireEvent.change(screen.getByLabelText('Link expires'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))

    const field = await screen.findByLabelText('Share link') as HTMLInputElement
    expect(field.value).toMatch(/\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/)
    const request = backend.requests.find((r) => r.method === 'POST' && r.path === '/shares')!
    const body = JSON.parse(request.body)
    expect(body.scope).toBe('path')
    expect(Date.parse(body.expires_at) - Date.now()).toBeGreaterThan(29 * 86_400_000)
    expect(request.body).not.toContain(readShareKeyFromHash(new URL(field.value).hash)!)

    fireEvent.click(screen.getByRole('button', { name: /Copy link/ }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(field.value))

    // Listed below; copying from the list gives the same link back.
    const row = await screen.findByTestId('shared-link')
    expect(row).toHaveTextContent('One branch')
    expect(row).toHaveTextContent('Expires')
    fireEvent.click(within(row).getByRole('button', { name: 'Copy this link' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(field.value))

    fireEvent.click(within(row).getByRole('button', { name: 'Revoke this link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(screen.queryByTestId('shared-link')).toBeNull())
    expect(backend.requests.some((r) => r.method === 'DELETE' && r.path.startsWith('/shares/'))).toBe(true)
  })

  it('shares the whole tree when chosen', async () => {
    const { chat } = await chatWithMessages()
    render(
      <DialogProvider>
        <ShareDialog open onClose={() => {}} chatId={chat.id} messageId={null} creds={OWNER} />
      </DialogProvider>,
    )
    fireEvent.click(screen.getByLabelText('Whole chat, every branch'))
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
    await screen.findByLabelText('Share link')
    expect(JSON.parse(backend.requests.find((r) => r.path === '/shares' && r.method === 'POST')!.body)).toMatchObject({ scope: 'tree', expires_at: null })
  })

  it('shows a readable error when sharing fails', async () => {
    render(
      <DialogProvider>
        <ShareDialog open onClose={() => {}} chatId="missing-chat" messageId={null} creds={OWNER} />
      </DialogProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})

describe('SharedLinksList (settings)', () => {
  it('lists every chat’s links with their decrypted chat titles', async () => {
    const { chat } = await chatWithMessages()
    const { createShareLink } = await import('@/lib/share-snapshot')
    await createShareLink({ chatId: chat.id, scope: 'tree', expiresInDays: null, creds: OWNER })
    render(
      <DialogProvider>
        <SharedLinksList creds={OWNER} showChatTitles />
      </DialogProvider>,
    )
    const row = await screen.findByTestId('shared-link')
    await waitFor(() => expect(row).toHaveTextContent('Recipes'))
    expect(row).toHaveTextContent('Whole chat')
    expect(row).toHaveTextContent('Never expires')
  })
})
