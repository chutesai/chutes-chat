import React from 'react'
import { AlertTriangle, Coins, ExternalLink, X } from 'lucide-react'
import type { ChutesBalance, SseErrorKind } from '@/lib/api'
import type { ModelInfo } from '@/lib/types'
import { useChutesBalanceStore } from '@/lib/stores/chutesBalanceStore'
import {
  LOW_BALANCE_USD,
  estimateReplyCost,
  formatBalance,
  formatReplyCost,
  priceLine,
  shortModelName,
} from '@/lib/chutes-pricing'
import { cn } from '@/components/ui'
import { safeTopUpUrl } from '@/lib/safe-urls'

/**
 * Billing UI. Every model call is billed to the user's own Chutes balance,
 * and the price is shown up front:
 * - `ChutesBilledNotice` sits above the composer: price, rough cost per
 *   reply, the live balance and "Add funds".
 * - `BalanceBadge` is the compact header chip.
 * - `BillingErrorBanner` explains a send Chutes refused to bill.
 */

export type BillingState = 'reconnect' | 'empty' | 'low' | 'ok'

export function billingState(balance: ChutesBalance | null | undefined): BillingState {
  if (balance && (balance.reconnect_needed || balance.connected === false)) return 'reconnect'
  const usd = balance?.balance_usd
  if (usd != null && usd <= 0) return 'empty'
  if (usd != null && usd < LOW_BALANCE_USD) return 'low'
  return 'ok'
}

/** The server's top-up link when it's https on chutes.ai; the known billing page otherwise. */
function topUpUrl(balance: ChutesBalance | null | undefined): string {
  return safeTopUpUrl(balance?.top_up_url)
}

function AddFundsLink({ balance, className = '' }: { balance: ChutesBalance | null | undefined; className?: string }) {
  return (
    <a
      href={topUpUrl(balance)}
      target="_blank"
      rel="noopener noreferrer"
      className={cn('inline-flex shrink-0 items-center gap-1 border border-boundary px-2 py-0.5 font-medium text-fg hover:border-fg hover:bg-surface', className)}
    >
      Add funds <ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
  )
}

/** Fetch the balance on mount (reusing a fresh cached value). */
function useBalance() {
  const balance = useChutesBalanceStore((s) => s.balance)
  const refresh = useChutesBalanceStore((s) => s.refresh)
  React.useEffect(() => {
    void refresh()
  }, [refresh])
  return { balance, refresh }
}

export function ChutesBilledNotice({
  model,
  busy = false,
  contextTokens,
}: {
  model: ModelInfo | undefined
  /** True while a reply streams; the balance refreshes when it ends. */
  busy?: boolean
  /** The chat's current context size, for the per-reply estimate. */
  contextTokens?: number
}) {
  const { balance, refresh } = useBalance()
  const wasBusy = React.useRef(busy)
  React.useEffect(() => {
    if (wasBusy.current && !busy) {
      // Chutes settles the charge right after the stream ends.
      const t = setTimeout(() => void refresh(true), 1500)
      wasBusy.current = busy
      return () => clearTimeout(t)
    }
    wasBusy.current = busy
  }, [busy, refresh])

  const state = billingState(balance)
  const prices = model ? priceLine(model) : null
  const perReply = model ? formatReplyCost(estimateReplyCost(model, contextTokens || undefined)) : null

  return (
    <div
      className={cn(
        'mb-2 flex items-center gap-2 border-y px-1 py-1.5 text-xs leading-snug',
        state === 'ok' ? 'border-transparent text-muted'
          : state === 'low' ? 'border-warning/50 bg-warning-surface px-3 text-fg'
            : 'border-danger/50 bg-danger-surface px-3 text-fg',
      )}
      data-testid="chutes-billed-notice"
      data-state={state}
      role="status"
    >
      {state === 'ok' || state === 'low'
        ? <Coins className={cn('h-3.5 w-3.5 shrink-0', state === 'low' ? 'text-warning' : 'text-copper')} strokeWidth={1.75} aria-hidden="true" />
        : <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-danger" strokeWidth={1.75} aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        {state === 'reconnect' ? (
          <span>This app can&apos;t reach your Chutes account. Sign out and sign in with Chutes again to keep chatting.</span>
        ) : state === 'empty' ? (
          <span>
            Your Chutes balance is <b className="font-semibold">{formatBalance(balance?.balance_usd)}</b>. Add funds to keep chatting.
          </span>
        ) : (
          // The model's name stays whole (its column takes the room it needs first, and it wraps only past the line's
          // width); the rest of the line gives way.
          <span className={cn('min-w-0', model ? 'grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-1' : 'block truncate')}>
            {model ? <b className="min-w-0 font-medium text-fg [overflow-wrap:anywhere]" title={model.id}>{shortModelName(model.id)}</b> : null}
            <span className="min-w-0 truncate">
              {model ? '· ' : null}
              Billed to your Chutes balance
              {prices ? <span className="hidden font-mono text-[11px] sm:inline">{` · ${prices}`}</span> : null}
              {perReply ? ` · ${perReply} per reply` : null}
            </span>
          </span>
        )}
      </div>
      {(state === 'ok' || state === 'low') && balance?.balance_usd != null ? (
        <span className="shrink-0 font-mono font-medium tabular-nums text-fg" title="Your Chutes balance">
          {formatBalance(balance.balance_usd)} left
        </span>
      ) : null}
      {state !== 'reconnect' ? <AddFundsLink balance={balance} /> : null}
    </div>
  )
}

/** Compact header chip with the live balance, linking to the top-up page. */
export function BalanceBadge() {
  const { balance } = useBalance()
  const state = billingState(balance)
  const known = balance?.connected && balance.balance_usd != null
  return (
    <a
      href={topUpUrl(balance)}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="balance-badge"
      data-state={state}
      title="Your Chutes balance: every reply is billed to it. Click to add funds."
      className={cn(
        'inline-flex h-8 items-center gap-1.5 border px-2 font-mono text-[11.5px] tabular-nums hover:bg-surface',
        state === 'ok' ? 'border-border text-fg hover:border-boundary' : state === 'low' ? 'border-warning/60 text-warning' : 'border-danger/60 text-danger',
      )}
    >
      <Coins className={cn('h-3.5 w-3.5', state === 'ok' && 'text-copper')} strokeWidth={1.75} aria-hidden="true" />
      {state === 'reconnect' ? 'Reconnect Chutes' : known ? formatBalance(balance?.balance_usd) : 'Balance unavailable'}
    </a>
  )
}

const BILLING_KINDS: ReadonlyArray<NonNullable<SseErrorKind>> = ['chutes_balance', 'chutes_auth', 'chutes_billing_required']

/** Whether a failed send's kind is a billing refusal this banner explains. */
export function isBillingErrorKind(kind: SseErrorKind): boolean {
  return !!kind && BILLING_KINDS.includes(kind)
}

/**
 * Shown after a send Chutes refused to bill: an empty balance (Add funds)
 * or an account connection that needs a fresh sign-in.
 */
export function BillingErrorBanner({ kind, onDismiss }: { kind: SseErrorKind; onDismiss?: () => void }) {
  const balance = useChutesBalanceStore((s) => s.balance)
  if (!isBillingErrorKind(kind)) return null
  const lowBalance = kind === 'chutes_balance'
  return (
    <div
      role="alert"
      data-testid="billing-error-banner"
      data-kind={kind}
      className="mb-2 flex items-start gap-2 border-l-2 border-danger bg-danger-surface px-3 py-2 text-xs text-fg"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        {lowBalance ? (
          <span>
            Chutes declined the request: your balance{balance?.balance_usd != null ? ` (${formatBalance(balance.balance_usd)})` : ''} is too low. Add funds, then try again.
          </span>
        ) : (
          <span>Chutes didn&apos;t accept this app&apos;s access to your account. Sign out and sign in with Chutes again, then try again.</span>
        )}
      </div>
      {lowBalance ? <AddFundsLink balance={balance} /> : null}
      {onDismiss ? (
        <button type="button" aria-label="Dismiss" onClick={onDismiss} className="shrink-0 text-muted hover:text-fg">
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  )
}
