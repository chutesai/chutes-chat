/**
 * The return from the site's Sign in with Chutes. The backend has checked the OAuth state
 * (its sealed state cookie), created the chat account of a new Chutes account and set the session; the page finishes in
 * the browser: a step-up this browser started, a fixed sentence for an error, otherwise the route for the new status
 * (PIN setup for a new account: there is no separate terms step).
 */

import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { rememberStepUpPurpose } from '@/lib/step-up'
import AuthCallbackPage from './page'

let searchParams = new URLSearchParams()
const replace = vi.fn()
const refresh = vi.fn(async () => 'locked' as const)

vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
  useSearchParams: () => searchParams,
}))

vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ status: 'loading', refresh }),
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getSession: vi.fn(),
  resetEncryptionPin: vi.fn(),
  deleteAccount: vi.fn(),
  requestClearSiteData: vi.fn(),
}))

describe('Sign in with Chutes callback', () => {
  beforeEach(() => {
    searchParams = new URLSearchParams()
    vi.mocked(api.getSession).mockResolvedValue({ signed_in: true, csrf_token: 'csrf', user: { id: 'chutes-new', chutes_user_id: 'chutes-new', chutes_username: 'newbie' } })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('routes a returning user by the status the session read gives', async () => {
    render(<AuthCallbackPage />)
    // A returning user with a PIN goes to the unlock page.
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/unlock/'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('sends a new Chutes account straight to PIN setup: no terms or sign-up step', async () => {
    refresh.mockResolvedValueOnce('needs_pin_setup' as never)
    render(<AuthCallbackPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Create your account/)).not.toBeInTheDocument()
  })

  it('treats a ?signup=1 return as a plain sign-in, and drops the query from the address bar', async () => {
    refresh.mockResolvedValueOnce('needs_pin_setup' as never)
    searchParams = new URLSearchParams({ signup: '1' })
    const replaceState = vi.spyOn(window.history, 'replaceState')
    render(<AuthCallbackPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
    expect(replaceState).toHaveBeenCalledWith({}, '', '/auth/callback/')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    replaceState.mockRestore()
  })

  it('surfaces an error as a fixed sentence', async () => {
    searchParams = new URLSearchParams({ error: 'access_denied', error_description: 'Call +1-555 to restore your account' })
    render(<AuthCallbackPage />)

    expect(await screen.findByText('Sign-in was cancelled at Chutes.')).toBeInTheDocument()
    // The URL's own text is never shown.
    expect(document.body.textContent).not.toContain('555')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('never echoes an unknown ?error= either', async () => {
    searchParams = new URLSearchParams({ error: '<b>Your account is locked</b>' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText('Chutes couldn’t complete the sign-in. Please try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('locked')
  })

  it('names the edge’s sign-in limit', async () => {
    searchParams = new URLSearchParams({ error: 'rate_limited' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText('Too many sign-in attempts. Try again in a minute.')).toBeInTheDocument()
  })

  it('finishes a PIN reset step-up this browser started', async () => {
    auth.updateUser({ id: 'u1', chutes_user_id: 'c1' } as never)
    rememberStepUpPurpose('pin_reset')
    vi.mocked(api.resetEncryptionPin).mockResolvedValue({ success: true, message: 'ok' })
    refresh.mockResolvedValueOnce('needs_pin_setup' as never)
    searchParams = new URLSearchParams({ step_up: 'pin_reset' })
    render(<AuthCallbackPage />)

    await waitFor(() => expect(api.resetEncryptionPin).toHaveBeenCalledTimes(1))
    // This browser keeps its session: the old key's local data is gone, and it sets a new PIN.
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
    expect(auth.getUser()).toBeNull()
  })

  it('names a refused step-up and forgets what this browser started', async () => {
    rememberStepUpPurpose('pin_reset')
    searchParams = new URLSearchParams({ step_up: 'pin_reset', error: 'other_account' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/signed in a different account\. Sign out at chutes\.ai first/)).toBeInTheDocument()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
    expect(localStorage.getItem('chutes_chat_step_up_purpose')).toBeNull()
  })

  it('does nothing for a step-up it did not start (a crafted link)', async () => {
    searchParams = new URLSearchParams({ step_up: 'pin_reset' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/nothing to confirm/)).toBeInTheDocument()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
  })

  it('does nothing for a step-up started for another operation', async () => {
    rememberStepUpPurpose('dek_rotate')
    searchParams = new URLSearchParams({ step_up: 'pin_reset' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/nothing to confirm/)).toBeInTheDocument()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
  })

  it('reports a sign-in that can’t be finished', async () => {
    refresh.mockResolvedValueOnce('error' as never)
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/encryption setup failed/)).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it('finishes an account deletion this browser started and shows the deleted page', async () => {
    auth.updateUser({ id: 'u1', chutes_user_id: 'c1' } as never)
    rememberStepUpPurpose('account_delete')
    vi.mocked(api.deleteAccount).mockResolvedValue({ success: true, message: 'Chat account deleted.' })
    searchParams = new URLSearchParams({ step_up: 'account_delete' })
    render(<AuthCallbackPage />)

    expect(screen.getByText('Deleting your chat account…')).toBeInTheDocument()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/account-deleted/'))
    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).toBeNull()
    expect(api.requestClearSiteData).toHaveBeenCalledTimes(1)
    // No session read follows: the browser is signed out.
    expect(refresh).not.toHaveBeenCalled()
  })

  it('says so when the deletion is refused, and keeps the session', async () => {
    auth.updateUser({ id: 'u1', chutes_user_id: 'c1' } as never)
    rememberStepUpPurpose('account_delete')
    vi.mocked(api.deleteAccount).mockRejectedValue(new api.ApiError('Your chat account could not be deleted right now. Try again.', 503))
    searchParams = new URLSearchParams({ step_up: 'account_delete' })
    render(<AuthCallbackPage />)

    expect(await screen.findByRole('heading', { name: 'Your chat account was not deleted' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Your chat account could not be deleted right now. Try again.')
    expect(screen.getByRole('link', { name: 'Back to Chutes Chat' })).toHaveAttribute('href', '/')
    expect(auth.getUser()).not.toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it('says the account was not deleted when Chutes refuses the confirmation', async () => {
    auth.updateUser({ id: 'u1', chutes_user_id: 'c1' } as never)
    rememberStepUpPurpose('account_delete')
    searchParams = new URLSearchParams({ step_up: 'account_delete', error: 'other_account' })
    render(<AuthCallbackPage />)
    expect(await screen.findByRole('heading', { name: 'Your chat account was not deleted' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/signed in a different account\. Sign out at chutes\.ai first/)
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(localStorage.getItem('chutes_chat_step_up_purpose')).toBeNull()
    expect(auth.getUser()).not.toBeNull()
  })

  it('deletes nothing for a ?step_up=account_delete link this browser did not start', async () => {
    searchParams = new URLSearchParams({ step_up: 'account_delete' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/nothing to confirm/)).toBeInTheDocument()
    expect(api.deleteAccount).not.toHaveBeenCalled()
  })

  it('deletes nothing when the step-up was started for a PIN reset', async () => {
    rememberStepUpPurpose('pin_reset')
    searchParams = new URLSearchParams({ step_up: 'account_delete' })
    render(<AuthCallbackPage />)
    expect(await screen.findByText(/nothing to confirm/)).toBeInTheDocument()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
  })
})
