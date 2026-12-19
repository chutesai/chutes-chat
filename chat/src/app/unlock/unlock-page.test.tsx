/**
 * PIN unlock: the account's pin_kdf drives the derivation, and "Forgot PIN?"
 * runs a step-up before the reset (the dev step-up in test mode).
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const replace = vi.fn()
const unlock = vi.fn(async (_key: unknown) => 'ready' as const)
const refresh = vi.fn(async () => 'needs_pin_setup' as const)
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
}))
vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ status: 'locked', user: { id: 'u1', chutes_user_id: 'chutes-1' }, message: null, unlock, signOut: vi.fn(), refresh }),
}))
vi.mock('@/lib/config', () => ({ config: { API_URL: '/api/chat', TEST_MODE: true } }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getPinVerifyData: vi.fn(),
  testStepUp: vi.fn(),
  resetEncryptionPin: vi.fn(),
  deleteAccount: vi.fn(),
  requestClearSiteData: vi.fn(),
}))

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { createPinTestCiphertext } from '@/lib/session-key'
import UnlockPage from './page'

const LIGHT_KDF = { alg: 'argon2id' as const, m: 19456, t: 2, p: 1, v: 1 as const }

beforeEach(() => {
  auth.updateUser({ id: 'u1', chutes_user_id: 'chutes-1' } as never)
})

afterEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

describe('UnlockPage', () => {
  it('derives with the account\'s pin_kdf and hands the verified key to unlock', async () => {
    const made = await createPinTestCiphertext('chutes-1', '135790', LIGHT_KDF)
    vi.mocked(api.getPinVerifyData).mockResolvedValue({
      chutes_user_id: 'chutes-1', pin_salt: made.pinSalt, test_ciphertext: made.testCiphertext, test_iv: made.testIv, pin_kdf: LIGHT_KDF,
    })
    render(<UnlockPage />)
    fireEvent.change(screen.getByLabelText('Encryption PIN'), { target: { value: '135790' } })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1))
    expect(unlock.mock.calls[0][0]).toMatchObject({ key: made.sessionKey.key, kdf: LIGHT_KDF })
    expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
  })

  it('refuses server KDF parameters it would not accept, without unlocking', async () => {
    vi.mocked(api.getPinVerifyData).mockResolvedValue({
      chutes_user_id: 'chutes-1', pin_salt: 'AAAAAAAAAAAAAAAAAAAAAA==', test_ciphertext: 'x', test_iv: 'y', pin_kdf: { ...LIGHT_KDF, m: 8 },
    })
    render(<UnlockPage />)
    fireEvent.change(screen.getByLabelText('Encryption PIN'), { target: { value: '1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByText(/aren’t supported|aren't supported/)).toBeInTheDocument()
    expect(unlock).not.toHaveBeenCalled()
  })

  it('"Forgot PIN?" confirms with a step-up first, then resets and goes on to a new PIN', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(api.testStepUp).mockResolvedValue()
    vi.mocked(api.resetEncryptionPin).mockResolvedValue({ success: true, message: 'ok' })
    render(<UnlockPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Forgot PIN?' }))
    await waitFor(() => expect(api.resetEncryptionPin).toHaveBeenCalledTimes(1))
    expect(api.testStepUp).toHaveBeenCalledWith('pin_reset')
    expect(vi.mocked(api.testStepUp).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.resetEncryptionPin).mock.invocationCallOrder[0])
    // The old key's local data is gone; this browser keeps its session and sets a new PIN.
    expect(auth.getUser()).toBeNull()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/setup-pin/'))
  })

  it('does nothing when the reset is not confirmed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(<UnlockPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Forgot PIN?' }))
    expect(api.testStepUp).not.toHaveBeenCalled()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
  })

  it('offers "Delete chat account" to a locked account, without the PIN', async () => {
    vi.mocked(api.testStepUp).mockResolvedValue()
    vi.mocked(api.deleteAccount).mockResolvedValue({ success: true, message: 'Chat account deleted.' })
    render(<UnlockPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
    expect(screen.getByText('Your Chutes account and balance are not affected.')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('delete-account-confirm'))

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/account-deleted/'))
    expect(api.testStepUp).toHaveBeenCalledWith('account_delete')
    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
    expect(api.getPinVerifyData).not.toHaveBeenCalled()
    expect(api.resetEncryptionPin).not.toHaveBeenCalled()
    expect(auth.getUser()).toBeNull()
  })
})
