/**
 * Share pages hold the stored key back ('standby') until the viewer asks
 * for it; leaving a share page loads it. The provider module registers the
 * sign-out cleanups on every page.
 */

import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const nav = vi.hoisted(() => ({ pathname: '/s/abc' }))
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  usePathname: () => nav.pathname,
}))
vi.mock('@/lib/encryption-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/encryption-bootstrap')>()),
  bootstrapEncryption: vi.fn(),
  unlockWithSessionKey: vi.fn(async () => true),
}))

import { bootstrapEncryption } from '@/lib/encryption-bootstrap'
import { SESSION_CLEANUPS } from '@/lib/session-cleanup'
import { EncryptionProvider, defersUnlock, useEncryption } from './encryption-provider'

let latest: ReturnType<typeof useEncryption> | null = null
function Probe() {
  latest = useEncryption()
  return <span data-testid="status">{latest.status}</span>
}

beforeEach(() => {
  nav.pathname = '/s/abc'
  vi.mocked(bootstrapEncryption).mockImplementation(async (options) => (
    options?.deferUnlock ? { status: 'standby', user: { id: 'u1' } as never } : { status: 'ready', user: { id: 'u1' } as never }
  ))
})

afterEach(() => {
  vi.clearAllMocks()
  latest = null
})

describe('EncryptionProvider', () => {
  it('only share pages defer the unlock', () => {
    expect(defersUnlock('/s/abc')).toBe(true)
    expect(defersUnlock('/')).toBe(false)
    expect(defersUnlock('/signin')).toBe(false)
    expect(defersUnlock('/settings')).toBe(false)
  })

  it('on a share page bootstraps without loading the key, and activate() loads it', async () => {
    render(<EncryptionProvider><Probe /></EncryptionProvider>)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('standby'))
    expect(bootstrapEncryption).toHaveBeenLastCalledWith({ deferUnlock: true })
    await act(async () => { await latest!.activate() })
    expect(bootstrapEncryption).toHaveBeenLastCalledWith({ deferUnlock: false })
    expect(screen.getByTestId('status')).toHaveTextContent('ready')
  })

  it('leaving the share page loads the key held back there', async () => {
    const view = render(<EncryptionProvider><Probe /></EncryptionProvider>)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('standby'))
    nav.pathname = '/'
    view.rerender(<EncryptionProvider><Probe /></EncryptionProvider>)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'))
    expect(bootstrapEncryption).toHaveBeenLastCalledWith({ deferUnlock: false })
  })

  it('other pages load the key on bootstrap', async () => {
    nav.pathname = '/'
    render(<EncryptionProvider><Probe /></EncryptionProvider>)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'))
    expect(bootstrapEncryption).toHaveBeenCalledWith({ deferUnlock: false })
  })

  it('loading the provider registers every sign-out cleanup (root layout → every page)', () => {
    expect(SESSION_CLEANUPS.length).toBeGreaterThanOrEqual(6)
  })
})
