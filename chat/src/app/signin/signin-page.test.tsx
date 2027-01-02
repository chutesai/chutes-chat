/**
 * Sign-in page: the site's Sign in with Chutes start, and the test-mode
 * fake-user sign-in that must only render when the frontend is built in test
 * mode.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/lib/api'
import { config } from '@/lib/config'
import { markPinResetNotice } from '@/lib/session-key'
import { navigate, useSearchParams } from '@/lib/nav'
import SignInPage from './page'

const replace = vi.fn()
const refresh = vi.fn(async () => 'needs_pin_setup' as const)
let status = 'signed_out'

vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
  useSearchParams: vi.fn(() => new URLSearchParams()),
  navigate: vi.fn(),
}))

vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ status, refresh }),
}))

vi.mock('@/lib/config', () => ({
  config: { API_URL: '/api/chat', TEST_MODE: false },
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  testLogin: vi.fn(),
}))

describe('Sign-in page', () => {
  beforeEach(() => {
    status = 'signed_out'
    ;(config as { TEST_MODE: boolean }).TEST_MODE = false
    vi.mocked(api.testLogin).mockResolvedValue()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('offers only "Sign in with Chutes" outside test mode', () => {
    render(<SignInPage />)
    expect(screen.getByRole('button', { name: 'Sign in with Chutes' })).toBeInTheDocument()
    expect(screen.queryByText('Test-mode sign-in')).not.toBeInTheDocument()
    expect(screen.queryByText(/password/i)).not.toBeInTheDocument()
  })

  it('goes to the site’s OAuth start, which comes back to the callback page', async () => {
    render(<SignInPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Chutes' }))
    expect(navigate).toHaveBeenCalledWith('/api/auth/oauth/start?next=%2Fauth%2Fcallback%2F')
    expect(screen.getByRole('button', { name: /Redirecting to Chutes/ })).toBeDisabled()
    // The browser keeps no OAuth state: the backend's sealed cookie is the login-CSRF check.
    expect(localStorage.length).toBe(0)
  })

  it('links people with a hotkey straight to the Chutes sign-in service', () => {
    render(<SignInPage />)
    expect(screen.getByRole('link', { name: 'Sign in with a hotkey' })).toHaveAttribute('href', '/api/auth/oauth/start?next=%2Fauth%2Fcallback%2F&intent=hotkey')
  })

  it('says how to use another account, with the page that signs out', () => {
    render(<SignInPage />)
    expect(screen.getByRole('link', { name: /^chutes\.ai/ })).toHaveAttribute('href', 'https://chutes.ai/sign-in/')
    expect(screen.getByText(/^To use another account, sign out at/)).toHaveTextContent('To use another account, sign out at chutes.ai ↗ first.')
  })

  it('never echoes ?error= text from the URL', async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce(
      new URLSearchParams('error=Your+account+is+locked.+Call+555-0100') as unknown as ReturnType<typeof useSearchParams>,
    )
    render(<SignInPage />)
    expect(screen.getByText('Chutes couldn’t complete the sign-in. Please try again.')).toBeInTheDocument()
    expect(screen.queryByText(/555-0100/)).not.toBeInTheDocument()
  })

  it.each([
    ['expired', /took too long/],
    ['blocked', /can’t use Chutes Chat/],
    ['unavailable', /isn’t available right now/],
    ['rate_limited', /Too many sign-in attempts/],
  ])('names the site’s ?error=%s in a fixed sentence', (code, sentence) => {
    vi.mocked(useSearchParams).mockReturnValueOnce(new URLSearchParams({ error: code }) as unknown as ReturnType<typeof useSearchParams>)
    render(<SignInPage />)
    expect(screen.getByText(sentence)).toBeInTheDocument()
  })

  it('says so once when the server didn’t confirm a sign-out', async () => {
    const takeSignOutIncomplete = vi.spyOn(api, 'takeSignOutIncomplete').mockReturnValueOnce(true)
    render(<SignInPage />)
    expect(screen.getByText(/couldn’t confirm the sign-out/)).toBeInTheDocument()
    takeSignOutIncomplete.mockRestore()
  })

  it('shows the test-mode sign-in in test mode and routes by the new status', async () => {
    ;(config as { TEST_MODE: boolean }).TEST_MODE = true
    render(<SignInPage />)

    fireEvent.change(screen.getByLabelText('Fake Chutes username'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test-mode sign-in' }))

    await waitFor(() => expect(api.testLogin).toHaveBeenCalledWith('alice'))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
  })

  it('sends a new account straight to PIN setup', async () => {
    status = 'needs_pin_setup'
    render(<SignInPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
  })

  it('redirects a signed-in user to the page for their status', async () => {
    status = 'locked'
    render(<SignInPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/unlock/'))
  })

  it('explains a PIN reset once', async () => {
    markPinResetNotice()
    const first = render(<SignInPage />)
    expect(await screen.findByText(/Your PIN was reset/)).toBeInTheDocument()
    first.unmount()
    render(<SignInPage />)
    expect(screen.queryByText(/Your PIN was reset/)).not.toBeInTheDocument()
  })
})
