import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/lib/api'
import type { ModelInfo } from '@/lib/types'
import { useChutesBalanceStore } from '@/lib/stores/chutesBalanceStore'
import { BalanceBadge, BillingErrorBanner, ChutesBilledNotice, billingState, isBillingErrorKind } from './chutes-billing'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getChutesBalance: vi.fn(),
}))

const MODEL: ModelInfo = { id: 'zai-org/GLM-5.3', pricing: { prompt: 1.225, completion: 3.85 } }
const TOP_UP = 'https://chutes.ai/app/api/billing-balance'

const balance = (balance_usd: number | null, extra: Partial<api.ChutesBalance> = {}): api.ChutesBalance => ({
  connected: true,
  balance_usd,
  top_up_url: TOP_UP,
  ...extra,
})

beforeEach(() => {
  useChutesBalanceStore.getState().reset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(api.getChutesBalance).mockReset()
})

describe('ChutesBilledNotice', () => {
  it('says the reply is billed to the Chutes balance and shows what is left', async () => {
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(12.4))
    render(<ChutesBilledNotice model={MODEL} contextTokens={18_400} />)

    const notice = await screen.findByTestId('chutes-billed-notice')
    await waitFor(() => expect(notice).toHaveTextContent('$12.40 left'))
    expect(notice).toHaveAttribute('data-state', 'ok')
    expect(notice).toHaveTextContent('GLM-5.3')
    expect(notice).toHaveTextContent('Billed to your Chutes balance')
    expect(notice).toHaveTextContent('$1.225 in / $3.85 out per 1M tokens')
    expect(notice).toHaveTextContent('about $0.025 per reply')
    expect(screen.getByRole('link', { name: /add funds/i })).toHaveAttribute('href', TOP_UP)
  })

  it.each([
    'https://untrusted.example/top-up',
    'http://chutes.ai/app/api/billing-balance',
    'javascript:alert(1)',
  ])('never links Add funds to %s', async (url) => {
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(0.62, { top_up_url: url }))
    render(<ChutesBilledNotice model={MODEL} />)
    await waitFor(() => expect(screen.getByTestId('chutes-billed-notice')).toHaveAttribute('data-state', 'low'))
    expect(screen.getByRole('link', { name: /add funds/i })).toHaveAttribute('href', TOP_UP)
  })

  it.each([
    [0.62, 'low'],
    [0, 'empty'],
  ])('flags a balance of $%s as %s', async (usd, state) => {
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(usd))
    render(<ChutesBilledNotice model={MODEL} />)
    await waitFor(() => expect(screen.getByTestId('chutes-billed-notice')).toHaveAttribute('data-state', state))
    expect(screen.getByRole('link', { name: /add funds/i })).toBeInTheDocument()
  })

  it('asks to sign in again when the stored Chutes token stopped working', async () => {
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(null, { reconnect_needed: true }))
    render(<ChutesBilledNotice model={MODEL} />)
    await waitFor(() => expect(screen.getByTestId('chutes-billed-notice')).toHaveAttribute('data-state', 'reconnect'))
    expect(screen.getByTestId('chutes-billed-notice')).toHaveTextContent('sign in with Chutes again')
    expect(screen.queryByRole('link', { name: /add funds/i })).toBeNull()
  })

  it('treats a disconnected account like one that needs a fresh sign-in', () => {
    expect(billingState(balance(null, { connected: false }))).toBe('reconnect')
    expect(billingState(null)).toBe('ok')
  })

  it('refreshes the balance after a billed reply finishes', async () => {
    vi.useFakeTimers()
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(12.4))
    const { rerender } = render(<ChutesBilledNotice model={MODEL} busy />)
    await act(async () => {})
    expect(api.getChutesBalance).toHaveBeenCalledTimes(1)

    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(12.37))
    rerender(<ChutesBilledNotice model={MODEL} busy={false} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    expect(api.getChutesBalance).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('chutes-billed-notice')).toHaveTextContent('$12.37 left')
  })
})

describe('BalanceBadge', () => {
  it('shows the balance and links to the top-up page', async () => {
    vi.mocked(api.getChutesBalance).mockResolvedValue(balance(5))
    render(<BalanceBadge />)
    const badge = screen.getByTestId('balance-badge')
    await waitFor(() => expect(badge).toHaveTextContent('$5.00'))
    expect(badge).toHaveAttribute('href', TOP_UP)
    expect(badge).toHaveAttribute('data-state', 'ok')
  })

  it('says when the balance is unavailable', async () => {
    vi.mocked(api.getChutesBalance).mockRejectedValue(new Error('offline'))
    render(<BalanceBadge />)
    await waitFor(() => expect(api.getChutesBalance).toHaveBeenCalled())
    expect(screen.getByTestId('balance-badge')).toHaveTextContent('Balance unavailable')
  })
})

describe('BillingErrorBanner', () => {
  it('offers Add funds for a low balance', () => {
    useChutesBalanceStore.setState({ balance: balance(0.01), fetchedAt: Date.now() })
    const onDismiss = vi.fn()
    render(<BillingErrorBanner kind="chutes_balance" onDismiss={onDismiss} />)
    const banner = screen.getByTestId('billing-error-banner')
    expect(banner).toHaveTextContent('balance ($0.01) is too low')
    expect(screen.getByRole('link', { name: /add funds/i })).toHaveAttribute('href', TOP_UP)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalled()
  })

  it.each(['chutes_auth', 'chutes_billing_required'] as const)('asks to sign in again for %s', (kind) => {
    render(<BillingErrorBanner kind={kind} />)
    expect(screen.getByTestId('billing-error-banner')).toHaveTextContent('sign in with Chutes again')
    expect(screen.queryByRole('link', { name: /add funds/i })).toBeNull()
  })

  it('renders nothing for other errors', () => {
    const { container } = render(<BillingErrorBanner kind="rate_limited" />)
    expect(container).toBeEmptyDOMElement()
    expect(isBillingErrorKind('chutes_balance')).toBe(true)
    expect(isBillingErrorKind(undefined)).toBe(false)
  })
})
