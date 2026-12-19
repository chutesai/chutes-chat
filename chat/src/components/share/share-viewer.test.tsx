import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn() }
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => router,
}))

const encryption: { status: string; user: { id: string } | null; activate: ReturnType<typeof vi.fn> } = { status: 'signed_out', user: null, activate: vi.fn() }
vi.mock('@/components/encryption-provider', () => ({ useEncryption: () => encryption }))

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import { cleanupDecryptedFiles } from '@/lib/file-decryption'
import { uploadEncryptedFile } from '@/lib/file-upload'
import { peekPendingShare, rememberPendingShare } from '@/lib/pending-share'
import { bytesToBase64Url } from '@/lib/share-crypto'
import { createShareLink } from '@/lib/share-snapshot'
import { installFakeShareBackend, type FakeShareBackend } from '@/lib/testing/fake-share-backend'
import { encryptMessageContent, encryptText } from '@/lib/utils/encryptionHelper'
import { ShareViewer } from './share-viewer'

const OWNER = { userId: 'owner' }
let backend: FakeShareBackend
const deks = new Map<string, CryptoKey>()

async function signInAs(userId: string) {
  backend.signIn(`token-${userId}`)
  localStorage.setItem('chutes_chat_user', JSON.stringify({ id: userId }))
  EncryptionService.clearCachedDek()
  if (!deks.has(userId)) deks.set(userId, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
  EncryptionService.cacheDek(userId, deks.get(userId)!)
}

function signOutLocally() {
  backend.signOut()
  localStorage.clear()
  EncryptionService.clearCachedDek()
}

async function store(chatId: string, sender: 'user' | 'assistant', text: string, parent: string | null, at: string, extras = {}, fileIds: string[] = []) {
  const clientId = crypto.randomUUID()
  const encrypted = await encryptMessageContent(text, extras, OWNER, { chatId, messageId: clientId })
  return (await api.storeMessage({
    chatId, sender, encryptedContent: encrypted.encryptedContent, iv: encrypted.iv, salt: '', enc_version: 3, client_id: clientId,
    ...(parent ? { parent_message_id: parent } : {}), timestamp: at, ...(fileIds.length ? { file_ids: fileIds } : {}),
    ...(sender === 'assistant' ? { model: 'zai-org/GLM-5.3-TEE' } : {}),
  })).id
}

/** The owner shares a chat whose question has two versions of the answer, the first with an image. */
async function ownerShares(scope: 'path' | 'tree') {
  await signInAs('owner')
  const chat = await api.createChat({})
  const title = await encryptText('Trip plan', OWNER, Aad.title(chat.id))
  await api.updateChatTitle(chat.id, { title_encrypted: title.encryptedContent, title_iv: title.iv, title_enc_version: 3 })
  const image = await uploadEncryptedFile({ bytes: new Uint8Array([1, 2, 3]), metadata: { name: 'map.png', mime: 'image/png', kind: 'image' }, purpose: 'generated', creds: OWNER })
  const q = await store(chat.id, 'user', 'Where should we go?', null, '2026-12-01T10:00:00Z')
  await store(chat.id, 'assistant', 'First answer', q, '2026-12-01T10:00:01Z', { images: [{ file_id: image.file_id, prompt: 'a map', model: 'z-image-turbo' }] }, [image.file_id])
  await store(chat.id, 'assistant', 'Second answer', q, '2026-12-01T10:00:02Z')
  const created = await createShareLink({ chatId: chat.id, scope, expiresInDays: null, creds: OWNER, origin: 'http://localhost' })
  signOutLocally()
  cleanupDecryptedFiles()
  return created
}

function openAt(url: string) {
  const u = new URL(url)
  window.history.replaceState(null, '', u.pathname + u.hash)
  return u.pathname.split('/').pop()!
}

beforeEach(() => {
  deks.clear()
  backend = installFakeShareBackend({ 'token-owner': 'owner', 'token-viewer': 'viewer' })
  encryption.status = 'signed_out'
  encryption.user = null
  encryption.activate = vi.fn(async () => 'ready')
  router.push.mockReset()
  router.replace.mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  EncryptionService.clearCachedDek()
  window.history.replaceState(null, '', '/')
})

describe('ShareViewer', () => {
  it('decrypts with the key from the fragment and removes it from the address bar', async () => {
    const { url } = await ownerShares('tree')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    const shareId = openAt(url)
    expect(window.location.hash).toMatch(/^#k=/)

    render(<ShareViewer shareId={shareId} />)
    expect(await screen.findByRole('heading', { name: 'Trip plan' })).toBeInTheDocument()
    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe(`/s/${shareId}`)
    expect(replaceSpy).toHaveBeenCalled()
    const lastUrl = String(replaceSpy.mock.calls.at(-1)![2])
    expect(lastUrl).not.toContain('#')
    // A fresh (null) history state, not the old entry's object.
    expect(replaceSpy.mock.calls.at(-1)![0]).toBeNull()

    // The snapshot's active branch: the newest answer.
    expect(screen.getByText('Where should we go?')).toBeInTheDocument()
    expect(screen.getByText('Second answer')).toBeInTheDocument()
    expect(screen.queryByText('First answer')).toBeNull()
    expect(screen.getAllByText('GLM-5.3').length).toBeGreaterThan(0)

    // Version navigation over the shared branches.
    const reply = screen.getByText('Second answer').closest('[data-testid="shared-message"]') as HTMLElement
    expect(within(reply).getByTestId('branch-navigator')).toHaveTextContent('2 / 2')
    fireEvent.click(within(reply).getByRole('button', { name: 'Previous version' }))
    expect(await screen.findByText('First answer')).toBeInTheDocument()

    // The generated image decrypts through the public share route, without credentials.
    // Re-query on every check: a re-render can replace the element, and a
    // reference held from before would stay detached in "loading".
    await waitFor(() => expect(screen.getByTestId('generated-image')).toHaveAttribute('data-state', 'ready'), { timeout: 5000 })
    expect(screen.getByTestId('generated-image').querySelector('img')!.getAttribute('src')).toMatch(/^blob:/)
    const fileFetch = backend.requests.find((r) => r.path.includes('/files/') && r.path.startsWith('/public/'))!
    expect(fileFetch.headers.get('Authorization')).toBeNull()
    expect(fileFetch.headers.get('X-CSRF-Token')).toBeNull()
    expect(fileFetch.credentials).toBe('omit')
    replaceSpy.mockRestore()
  })

  it('says so when the link has no key', async () => {
    const { share } = await ownerShares('path')
    window.history.replaceState(null, '', `/s/${share.id}`)
    render(<ShareViewer shareId={share.id} />)
    expect(await screen.findByTestId('share-state')).toHaveAttribute('data-state', 'no-key')
    expect(screen.getByText('This link is incomplete')).toBeInTheDocument()
    // Nothing was fetched without a key.
    expect(backend.requests.some((r) => r.path.startsWith('/public/'))).toBe(false)
  })

  it('says so when the key is wrong', async () => {
    const { share } = await ownerShares('path')
    const wrong = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    window.history.replaceState(null, '', `/s/${share.id}#k=${wrong}`)
    render(<ShareViewer shareId={share.id} />)
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'wrong-key'))
    expect(window.location.hash).toBe('')
  })

  it('says so when the key is damaged', async () => {
    const { share } = await ownerShares('path')
    window.history.replaceState(null, '', `/s/${share.id}#k=short`)
    render(<ShareViewer shareId={share.id} />)
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'wrong-key'))
  })

  it('shows one unavailable state for revoked and unknown links', async () => {
    const { share, url } = await ownerShares('path')
    await signInAs('owner')
    await api.revokeShare(share.id)
    signOutLocally()
    openAt(url)
    render(<ShareViewer shareId={share.id} />)
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'unavailable'))
    cleanup()
    window.history.replaceState(null, '', `/s/never-existed${new URL(url).hash}`)
    render(<ShareViewer shareId="never-existed" />)
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'unavailable'))
  })

  it('sends a signed-out viewer to sign in, keeping the key in this tab only', async () => {
    const { url } = await ownerShares('path')
    const shareId = openAt(url)
    const key = new URL(url).hash.slice(3)
    render(<ShareViewer shareId={shareId} />)
    fireEvent.click(await screen.findByRole('button', { name: /Continue in your account/ }))
    expect(router.push).toHaveBeenCalledWith('/signin/')
    expect(peekPendingShare(shareId)?.key).toBe(key)
    // Never in a URL.
    expect(router.push.mock.calls.flat().join(' ')).not.toContain(key)
  })

  it('back from sign-in, picks the key up and copies the chat into the account', async () => {
    const { url } = await ownerShares('path')
    const shareId = new URL(url).pathname.split('/').pop()!
    rememberPendingShare(shareId, new URL(url).hash.slice(3))
    window.history.replaceState(null, '', `/s/${shareId}`)
    await signInAs('viewer')
    encryption.status = 'ready'
    encryption.user = { id: 'viewer' }

    render(<ShareViewer shareId={shareId} />)
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/\?c=/)))
    const chatId = decodeURIComponent(String(router.push.mock.calls[0][0]).slice(4))
    expect(backend.chats.get(chatId)?.owner).toBe('viewer')
    expect([...backend.messages.values()].filter((m) => m.chat_id === chatId)).toHaveLength(2)
    expect(peekPendingShare()).toBeNull()
  })

  it('keeps the stored key unloaded until Continue, then loads it and copies', async () => {
    const { url } = await ownerShares('path')
    const shareId = openAt(url)
    await signInAs('viewer')
    EncryptionService.clearCachedDek() // standby: a key is stored, not loaded
    encryption.status = 'standby'
    encryption.user = { id: 'viewer' }
    encryption.activate = vi.fn(async () => {
      EncryptionService.cacheDek('viewer', deks.get('viewer')!)
      encryption.status = 'ready'
      return 'ready'
    })
    render(<ShareViewer shareId={shareId} />)
    const button = await screen.findByRole('button', { name: /Continue in your account/ })
    // Reading the share never needed the DEK.
    expect(EncryptionService.getCachedDek('viewer')).toBeNull()
    expect(encryption.activate).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/\?c=/)))
    expect(encryption.activate).toHaveBeenCalledTimes(1)
  })

  it('sends a standby viewer whose stored key no longer works to unlock', async () => {
    const { url } = await ownerShares('path')
    const shareId = openAt(url)
    encryption.status = 'standby'
    encryption.user = { id: 'viewer' }
    encryption.activate = vi.fn(async () => 'locked')
    render(<ShareViewer shareId={shareId} />)
    fireEvent.click(await screen.findByRole('button', { name: /Continue in your account/ }))
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/unlock/'))
    expect(peekPendingShare(shareId)).not.toBeNull()
  })

  it('copies on click for a signed-in, unlocked viewer', async () => {
    const { url } = await ownerShares('tree')
    const shareId = openAt(url)
    await signInAs('viewer')
    encryption.status = 'ready'
    encryption.user = { id: 'viewer' }
    render(<ShareViewer shareId={shareId} />)
    const button = await screen.findByRole('button', { name: /Continue in your account/ })
    // No automatic copy without a pending request.
    expect(router.push).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(button)
    })
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/\?c=/)))
    const viewerMessages = [...backend.messages.values()].filter((m) => backend.chats.get(m.chat_id)?.owner === 'viewer')
    expect(viewerMessages).toHaveLength(3)
  })
})

describe('ShareViewer, the link opened again in the same tab', () => {
  it('reads the new fragment, strips it and refetches', async () => {
    const { share, url } = await ownerShares('path')
    const shareId = openAt(url)
    render(<ShareViewer shareId={shareId} />)
    expect(await screen.findByRole('heading', { name: 'Trip plan' })).toBeInTheDocument()
    await signInAs('owner')
    await api.revokeShare(share.id)
    signOutLocally()
    await act(async () => {
      window.history.replaceState(null, '', new URL(url).pathname + new URL(url).hash)
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'unavailable'))
    expect(window.location.hash).toBe('')
  })
})

describe('ShareViewer, a pending copy', () => {
  it('is taken out of sessionStorage once read, even when the link is gone', async () => {
    const { share, url } = await ownerShares('path')
    await signInAs('owner')
    await api.revokeShare(share.id)
    signOutLocally()
    rememberPendingShare(share.id, new URL(url).hash.slice(3))
    window.history.replaceState(null, '', `/s/${share.id}`)
    encryption.status = 'ready'
    encryption.user = { id: 'viewer' }
    render(<ShareViewer shareId={share.id} />)
    await waitFor(() => expect(screen.getByTestId('share-state')).toHaveAttribute('data-state', 'unavailable'))
    expect(peekPendingShare()).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
  })
})
