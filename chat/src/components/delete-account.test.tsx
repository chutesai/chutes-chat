/**
 * "Delete chat account": the confirmation says what goes and what stays, and confirming stops running calls, takes a
 * step-up for `account_delete`, deletes the account and lands on the account-deleted page. A refusal leaves the
 * account, the session and the dialog as they were.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mode = vi.hoisted(() => ({ test: true }))
const replace = vi.fn()
vi.mock('@/lib/config', () => ({
  config: {
    API_URL: '/api/chat',
    get TEST_MODE() { return mode.test },
  },
}))
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  cancelRunningCalls: vi.fn(async () => undefined),
  resumeRelayCalls: vi.fn(),
  testStepUp: vi.fn(async () => undefined),
  startStepUp: vi.fn(async () => 'https://api.chutes.ai/idp/authorize?state=s1'),
  deleteAccount: vi.fn(async () => ({ success: true, message: 'Chat account deleted.' })),
  getSession: vi.fn(async () => ({ signed_in: true })),
  requestClearSiteData: vi.fn(),
}))

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { accountDeletedHere, completeStepUp, deleteAccountWithStepUp, takeStepUpPurpose } from '@/lib/step-up'
import { DeleteAccountButton, LEAVE_TIMEOUT_MS } from './delete-account'

let assigned: string[]

function order(mock: unknown): number {
  return vi.mocked(mock as () => unknown).mock.invocationCallOrder[0]
}

function openDialog() {
  render(<DeleteAccountButton />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
  return within(screen.getByTestId('delete-account-dialog'))
}

beforeEach(() => {
  mode.test = true
  assigned = []
  auth.updateUser({ id: 'u1', chutes_user_id: 'c1' } as never)
  vi.stubGlobal('location', { ...window.location, href: 'http://localhost/', assign: (url: string) => { assigned.push(url) } })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
  auth._resetForTests()
})

/** A promise the test settles itself. */
function pending<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('DeleteAccountButton', () => {
  it('asks first, saying what is deleted and that the Chutes account and balance stay', () => {
    const dialog = openDialog()
    expect(dialog.getByRole('heading', { name: 'Delete chat account' })).toBeInTheDocument()
    expect(dialog.getByText('This deletes your chats, files, shared links, settings and PIN. It cannot be undone.')).toBeInTheDocument()
    expect(dialog.getByText('Your Chutes account and balance are not affected.')).toBeInTheDocument()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(api.cancelRunningCalls).not.toHaveBeenCalled()
  })

  it('does nothing when cancelled', () => {
    const dialog = openDialog()
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('delete-account-dialog')).not.toBeInTheDocument()
    expect(api.cancelRunningCalls).not.toHaveBeenCalled()
    expect(api.testStepUp).not.toHaveBeenCalled()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(auth.getUser()).not.toBeNull()
  })

  it('stops running calls, takes the step-up, deletes, clears this browser and shows the deleted page', async () => {
    const cleared = vi.fn()
    const unsubscribe = auth.onAuthCleared(cleared)
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/account-deleted/'))
    expect(api.testStepUp).toHaveBeenCalledWith('account_delete')
    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
    expect(order(api.cancelRunningCalls)).toBeLessThan(order(api.testStepUp))
    expect(order(api.testStepUp)).toBeLessThan(order(api.deleteAccount))
    // As a sign-out: the session, the keys and what the browser stored for the account.
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).toBeNull()
    expect(auth.getCsrfToken()).toBeNull()
    expect(api.requestClearSiteData).toHaveBeenCalledTimes(1)
    expect(order(api.deleteAccount)).toBeLessThan(order(api.requestClearSiteData))
    expect(accountDeletedHere()).toBe(true)
    unsubscribe()
  })

  it('outside test mode leaves for Chutes and deletes nothing yet', async () => {
    mode.test = false
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))

    await waitFor(() => expect(assigned).toEqual(['https://api.chutes.ai/idp/authorize?state=s1']))
    expect(api.startStepUp).toHaveBeenCalledWith('account_delete')
    expect(order(api.cancelRunningCalls)).toBeLessThan(order(api.startStepUp))
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(auth.getUser()).not.toBeNull()
    expect(replace).not.toHaveBeenCalled()
    // The callback page finishes what this browser started.
    expect(takeStepUpPurpose('account_delete')).toBe('account_delete')
  })

  it('works again when the browser comes back from Chutes to the page as it was left', async () => {
    mode.test = false
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))
    await waitFor(() => expect(assigned).toHaveLength(1))
    expect(dialog.getByTestId('delete-account-confirm')).toBeDisabled()

    const shown = new Event('pageshow') as PageTransitionEvent
    Object.defineProperty(shown, 'persisted', { value: true })
    fireEvent(window, shown)
    await waitFor(() => expect(dialog.getByTestId('delete-account-confirm')).toBeEnabled())
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
    expect(api.deleteAccount).not.toHaveBeenCalled()
    // What this browser started is over: the callback page would finish nothing.
    expect(takeStepUpPurpose('account_delete')).toBeNull()
  })

  it('gives the dialog back when the browser never left for Chutes', async () => {
    vi.useFakeTimers()
    mode.test = false
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(assigned).toHaveLength(1)
    expect(dialog.getByTestId('delete-account-confirm')).toBeDisabled()

    await act(async () => { await vi.advanceTimersByTimeAsync(LEAVE_TIMEOUT_MS - 1) })
    expect(dialog.getByTestId('delete-account-confirm')).toBeDisabled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(dialog.getByTestId('delete-account-confirm')).toBeEnabled()
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
    expect(api.deleteAccount).not.toHaveBeenCalled()
    // Called off: Cancel now cancels, and a return from Chutes after it finds nothing to finish.
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('delete-account-dialog')).not.toBeInTheDocument()
    expect(takeStepUpPurpose('account_delete')).toBeNull()
  })

  it('a confirmation after the browser came back starts over, and the first one’s timer is gone', async () => {
    vi.useFakeTimers()
    mode.test = false
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    const shown = new Event('pageshow') as PageTransitionEvent
    Object.defineProperty(shown, 'persisted', { value: true })
    await act(async () => { fireEvent(window, shown) })
    expect(localStorage.getItem('chutes_chat_step_up_purpose')).toBeNull()

    fireEvent.click(dialog.getByTestId('delete-account-confirm'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(assigned).toHaveLength(2)
    // The first confirmation's 15 s pass: the second is still on its way.
    await act(async () => { await vi.advanceTimersByTimeAsync(LEAVE_TIMEOUT_MS - 5_000) })
    expect(dialog.getByTestId('delete-account-confirm')).toBeDisabled()
    expect(takeStepUpPurpose('account_delete')).toBe('account_delete')
  })

  it('calls the deletion off when the dialog is removed while the browser has not left yet', async () => {
    mode.test = false
    const view = render(<DeleteAccountButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
    fireEvent.click(screen.getByTestId('delete-account-confirm'))
    await waitFor(() => expect(assigned).toHaveLength(1))
    expect(localStorage.getItem('chutes_chat_step_up_purpose')).not.toBeNull()
    view.unmount()
    expect(takeStepUpPurpose('account_delete')).toBeNull()
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
  })

  it('calls the deletion off when the dialog is removed while the request to start it is on its way', async () => {
    mode.test = false
    const starting = pending<string>()
    vi.mocked(api.startStepUp).mockReturnValueOnce(starting.promise)
    const view = render(<DeleteAccountButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
    fireEvent.click(screen.getByTestId('delete-account-confirm'))
    await waitFor(() => expect(api.startStepUp).toHaveBeenCalledTimes(1))
    view.unmount()
    starting.resolve('https://api.chutes.ai/idp/authorize?state=s1')
    await waitFor(() => expect(api.resumeRelayCalls).toHaveBeenCalled())
    expect(takeStepUpPurpose('account_delete')).toBeNull()
    expect(api.deleteAccount).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog, and does nothing once the deletion is under way', async () => {
    const stopping = pending()
    vi.mocked(api.cancelRunningCalls).mockReturnValueOnce(stopping.promise)
    const dialog = openDialog()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('delete-account-dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
    fireEvent.click(screen.getByTestId('delete-account-confirm'))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.getByTestId('delete-account-dialog')).toBeInTheDocument()
    expect(dialog).toBeTruthy()
    stopping.resolve()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/account-deleted/'))
  })

  it('a second click on the confirm button starts nothing more', async () => {
    const stopping = pending()
    vi.mocked(api.cancelRunningCalls).mockReturnValueOnce(stopping.promise)
    const dialog = openDialog()
    const confirm = dialog.getByTestId('delete-account-confirm')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    stopping.resolve()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/account-deleted/'))
    expect(api.testStepUp).toHaveBeenCalledTimes(1)
    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
  })

  it('deletes nothing when the dialog is removed while running replies are being stopped', async () => {
    const stopping = pending()
    vi.mocked(api.cancelRunningCalls).mockReturnValueOnce(stopping.promise)
    const view = render(<DeleteAccountButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete chat account' }))
    fireEvent.click(screen.getByTestId('delete-account-confirm'))
    // The page closes the panel the dialog is in.
    view.unmount()
    stopping.resolve()
    await waitFor(() => expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1))
    expect(api.testStepUp).not.toHaveBeenCalled()
    expect(api.startStepUp).not.toHaveBeenCalled()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(auth.getUser()).not.toBeNull()
  })

  it('shows a refusal, keeps the session and lets calls run again', async () => {
    vi.mocked(api.deleteAccount).mockRejectedValueOnce(new api.StepUpRequiredError('The confirmation expired. Confirm with Chutes again.'))
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))

    expect(await dialog.findByRole('alert')).toHaveTextContent('The confirmation expired. Confirm with Chutes again.')
    expect(auth.getUser()).not.toBeNull()
    expect(api.requestClearSiteData).not.toHaveBeenCalled()
    expect(api.resumeRelayCalls).toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(dialog.getByTestId('delete-account-confirm')).toBeEnabled()
  })

  it('shows a step-up that could not start', async () => {
    vi.mocked(api.testStepUp).mockRejectedValueOnce(new Error('Test-mode confirmation failed'))
    const dialog = openDialog()
    fireEvent.click(dialog.getByTestId('delete-account-confirm'))

    expect(await dialog.findByRole('alert')).toHaveTextContent('Test-mode confirmation failed')
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(api.resumeRelayCalls).toHaveBeenCalled()
  })

  it('can be disabled by the page', () => {
    render(<DeleteAccountButton disabled />)
    expect(screen.getByRole('button', { name: 'Delete chat account' })).toBeDisabled()
  })
})

describe('deleting with a step-up (lib/step-up.ts)', () => {
  it('the callback page’s step finishes the deletion', async () => {
    await expect(completeStepUp('account_delete')).resolves.toEqual({ kind: 'account_deleted' })
    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
    expect(order(api.cancelRunningCalls)).toBeLessThan(order(api.deleteAccount))
    expect(auth.getUser()).toBeNull()
    expect(api.requestClearSiteData).toHaveBeenCalledTimes(1)
  })

  it('a refusal changes nothing in this browser', async () => {
    vi.mocked(api.deleteAccount).mockRejectedValueOnce(new api.StepUpRequiredError())
    await expect(deleteAccountWithStepUp()).rejects.toMatchObject({ status: 403 })
    // The route refused: no need to ask whether the account is gone.
    expect(api.getSession).not.toHaveBeenCalled()
    expect(auth.getUser()).not.toBeNull()
    expect(api.requestClearSiteData).not.toHaveBeenCalled()
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
  })

  it('a server that could not delete (503) leaves the session, which the session read confirms', async () => {
    vi.mocked(api.deleteAccount).mockRejectedValueOnce(new api.ApiError('Your chat account could not be deleted right now. Try again.', 503))
    await expect(deleteAccountWithStepUp()).rejects.toMatchObject({ status: 503 })
    expect(api.getSession).toHaveBeenCalledTimes(1)
    expect(auth.getUser()).not.toBeNull()
    expect(api.requestClearSiteData).not.toHaveBeenCalled()
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the connection dropped', new TypeError('Failed to fetch')],
    ['a gateway timed out', new api.ApiError('The request timed out. Please try again.', 504)],
  ])('an answer that never came (%s) counts as deleted when the session is over', async (_label, failure) => {
    vi.mocked(api.deleteAccount).mockRejectedValueOnce(failure)
    vi.mocked(api.getSession).mockResolvedValueOnce({ signed_in: false })
    await expect(deleteAccountWithStepUp()).resolves.toBeUndefined()
    expect(auth.getUser()).toBeNull()
    expect(api.requestClearSiteData).toHaveBeenCalledTimes(1)
    expect(accountDeletedHere()).toBe(true)
  })

  it('an answer that never came is a failure when the session read fails too', async () => {
    vi.mocked(api.deleteAccount).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.mocked(api.getSession).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(deleteAccountWithStepUp()).rejects.toThrow('Failed to fetch')
    expect(auth.getUser()).not.toBeNull()
    expect(api.resumeRelayCalls).toHaveBeenCalledTimes(1)
  })
})
