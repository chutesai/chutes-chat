/**
 * The page a deleted chat account's browser lands on: a short notice, what is unaffected, and a sign-in link. Only the
 * page that deleted the account shows it; any other visit goes where the browser's status belongs.
 */

import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const replace = vi.fn()
const state = vi.hoisted(() => ({ status: 'signed_out', deletedHere: false }))
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
}))
vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ status: state.status }),
}))
vi.mock('@/lib/step-up', () => ({ accountDeletedHere: () => state.deletedHere }))

import { pageFor } from '@/app/root'
import AccountDeletedPage from './page'

afterEach(() => {
  vi.clearAllMocks()
  state.status = 'signed_out'
  state.deletedHere = false
})

describe('AccountDeletedPage', () => {
  it('is the page at /account-deleted/', () => {
    expect(pageFor('/account-deleted/')).toBe('account-deleted')
    expect(pageFor('/account-deleted')).toBe('account-deleted')
  })

  it('says the chat account was deleted, that the Chutes account is unaffected, and links to sign-in', () => {
    state.deletedHere = true
    render(<AccountDeletedPage />)
    expect(screen.getByRole('heading', { name: 'Your chat account was deleted.' })).toBeInTheDocument()
    expect(screen.getByText('Your Chutes account and balance are not affected.')).toBeInTheDocument()
    expect(screen.getByText('Signing in again starts a new chat account.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Sign in/ })).toHaveAttribute('href', '/signin/')
    expect(replace).not.toHaveBeenCalled()
  })

  it('shows the notice right after the deletion, before the session state has followed', () => {
    state.deletedHere = true
    state.status = 'ready'
    render(<AccountDeletedPage />)
    expect(screen.getByRole('heading', { name: 'Your chat account was deleted.' })).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([
    ['signed_out', '/signin/'],
    ['ready', '/'],
    ['locked', '/unlock/'],
    ['needs_pin_setup', '/setup-pin/'],
    ['error', '/'],
  ])('says nothing on a visit that deleted no account (%s), and goes to that status’s page', async (status, route) => {
    state.status = status
    render(<AccountDeletedPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith(route))
    expect(screen.queryByRole('heading', { name: 'Your chat account was deleted.' })).not.toBeInTheDocument()
  })

  it('waits for the session read on a direct visit', () => {
    state.status = 'loading'
    render(<AccountDeletedPage />)
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })
})
