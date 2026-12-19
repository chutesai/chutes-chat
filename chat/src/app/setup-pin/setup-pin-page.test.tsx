/**
 * PIN setup: the strength guidance warns about short PINs but never blocks
 * them (the PIN's length is the user's choice beyond the 4-character
 * minimum).
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/lib/api'
import * as sessionKey from '@/lib/session-key'
import SetupPinPage from './page'

const replace = vi.fn()
const refresh = vi.fn(async () => 'ready' as const)
const unlock = vi.fn(async (_key: unknown) => 'ready' as const)

vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
}))

vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({
    status: 'needs_pin_setup',
    user: { id: 'u1', chutes_user_id: 'chutes-1' },
    refresh,
    unlock,
    message: null,
  }),
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  setEncryptionPin: vi.fn(),
}))

function pinField() {
  return screen.getByLabelText(/^PIN/) as HTMLInputElement
}

describe('PIN setup strength guidance', () => {
  beforeEach(() => {
    vi.mocked(api.setEncryptionPin).mockResolvedValue({} as any)
    vi.spyOn(sessionKey, 'createPinTestCiphertext').mockResolvedValue({
      testCiphertext: 'ct', testIv: 'iv', pinSalt: 'salt', pinKdf: { alg: 'argon2id', m: 65536, t: 3, p: 1, v: 1 }, sessionKey: 'key',
    } as any)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('recommends 8+ characters or a passphrase before anything is typed', () => {
    render(<SetupPinPage />)
    expect(screen.getByTestId('pin-strength')).toHaveTextContent('8 or more characters, or a passphrase')
    expect(screen.queryByTestId('pin-warning')).toBeNull()
  })

  it('warns that a 4-digit PIN can be guessed quickly, without blocking it', async () => {
    render(<SetupPinPage />)
    fireEvent.change(pinField(), { target: { value: '4821' } })
    expect(screen.getByTestId('pin-strength-label')).toHaveTextContent('Weak')
    expect(screen.getByTestId('pin-warning')).toHaveTextContent(/4-digit PIN has only 10,000 possibilities/)
    expect(screen.getByTestId('pin-warning')).toHaveTextContent(/guess it quickly/)

    fireEvent.change(screen.getByLabelText('Confirm PIN'), { target: { value: '4821' } })
    const submit = screen.getByRole('button', { name: 'Set PIN' })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(api.setEncryptionPin).toHaveBeenCalled())
    expect(sessionKey.createPinTestCiphertext).toHaveBeenCalledWith('chutes-1', '4821')
    // The server stores the KDF parameters; the key goes to unlock (which stores the DEK), not to storage.
    expect(api.setEncryptionPin).toHaveBeenCalledWith({ pinSalt: 'salt', testCiphertext: 'ct', testIv: 'iv', pinKdf: { alg: 'argon2id', m: 65536, t: 3, p: 1, v: 1 } })
    await waitFor(() => expect(unlock).toHaveBeenCalledWith('key'))
    expect(localStorage.getItem('chutes_chat_session_key')).toBeNull()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
  })

  it('drops the warning for a passphrase and rates it strong', async () => {
    render(<SetupPinPage />)
    fireEvent.change(pinField(), { target: { value: 'correct horse battery staple' } })
    // The dictionary estimator loads as its own chunk: "Checking…" until then.
    await waitFor(() => expect(screen.getByTestId('pin-strength-label')).toHaveTextContent('Strong'), { timeout: 15_000 })
    expect(screen.queryByTestId('pin-warning')).toBeNull()
  })

  it('never rates a dictionary password Strong', async () => {
    render(<SetupPinPage />)
    for (const pin of ['Password123!', 'Summer2024!', 'P@ssw0rd', 'abcd1234!']) {
      fireEvent.change(pinField(), { target: { value: pin } })
      await waitFor(() => expect(screen.getByTestId('pin-strength-label')).toHaveTextContent('Weak'), { timeout: 15_000 })
      expect(screen.getByTestId('pin-warning')).toBeInTheDocument()
    }
  })

  it('enforces only the 4-character minimum', () => {
    render(<SetupPinPage />)
    fireEvent.change(pinField(), { target: { value: '123' } })
    fireEvent.change(screen.getByLabelText('Confirm PIN'), { target: { value: '123' } })
    expect(screen.getByRole('button', { name: 'Set PIN' })).toBeDisabled()
  })
})

describe('PIN setup accepts the terms', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('says under the PIN fields that setting a PIN accepts the Chutes Terms of Service and Privacy Policy', () => {
    render(<SetupPinPage />)
    const line = screen.getByTestId('pin-terms')
    expect(line).toHaveTextContent('By setting a PIN, you agree to the Chutes Terms of Service and Privacy Policy.')
    const terms = screen.getByRole('link', { name: 'Terms of Service' })
    const privacy = screen.getByRole('link', { name: 'Privacy Policy' })
    expect(terms).toHaveAttribute('href', 'https://chutes.ai/terms/')
    expect(privacy).toHaveAttribute('href', 'https://chutes.ai/privacy/')
    for (const link of [terms, privacy]) {
      expect(line).toContainElement(link)
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    }
    // Under both PIN fields, above the button; no separate checkbox to tick.
    const confirm = screen.getByLabelText('Confirm PIN')
    expect(confirm.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(line.compareDocumentPosition(screen.getByRole('button', { name: 'Set PIN' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})
