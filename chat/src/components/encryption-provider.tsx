import React from 'react'
import { usePathname } from '@/lib/nav'
import * as api from '@/lib/api'
import { auth, type User } from '@/lib/auth'
import { StaleEnrollmentError } from '@/lib/encryption'
import { bootstrapEncryption, unlockWithSessionKey, type EncryptionStatus } from '@/lib/encryption-bootstrap'
import type { PinSessionKey } from '@/lib/session-key'
// Registers every sign-out cleanup and the cross-tab sign-out listener on
// every page: this provider is rendered by the root layout.
import { SESSION_CHANNEL } from '@/lib/session-cleanup'

export type ProviderStatus = EncryptionStatus | 'loading' | 'error'

export interface EncryptionContextValue {
  status: ProviderStatus
  user: User | null
  /** Error text when status is 'error'; an informational note otherwise. */
  message: string | null
  /**
   * Bumped every time the DEK becomes available. Effects that decrypt
   * (chat list titles, cached summaries) depend on it to re-run after an
   * unlock.
   */
  readyEpoch: number
  /** Re-run the bootstrap (after sign-in, PIN setup, ...). Resolves to the new status. */
  refresh: () => Promise<ProviderStatus>
  /** Unlock with a verified PIN session key (stores the DEK, not the key). */
  unlock: (sessionKey: PinSessionKey) => Promise<ProviderStatus>
  /**
   * Share pages keep the stored key out of memory ('standby') until
   * the viewer asks for it: this loads it. Resolves the new status.
   */
  activate: () => Promise<ProviderStatus>
  signOut: () => Promise<void>
}

const EncryptionContext = React.createContext<EncryptionContextValue | null>(null)

interface State {
  status: ProviderStatus
  user: User | null
  message: string | null
  readyEpoch: number
}

/** Pages showing someone else's content: the key stays unloaded until asked for. */
export function defersUnlock(pathname: string | null | undefined): boolean {
  return Boolean(pathname && (pathname === '/s' || pathname.startsWith('/s/')))
}

// Tabs tell each other about an unlock, so a tab waiting on /unlock picks
// up the key another tab just stored (the channel sign-outs use too).

function openSessionChannel(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(SESSION_CHANNEL) : null
  } catch {
    return null
  }
}

/**
 * Owns the session + encryption state for the whole app: runs the
 * bootstrap on mount (and on demand), and drops to signed_out whenever
 * auth.clearAuth() fires (sign-out, rejected refresh, PIN reset, another
 * tab signing out).
 */
export function EncryptionProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const [state, setState] = React.useState<State>({
    status: 'loading',
    user: null,
    message: null,
    readyEpoch: 0,
  })
  // Monotonic run id: only the latest bootstrap may write state.
  const runRef = React.useRef(0)
  const deferUnlock = defersUnlock(pathname)

  const runBootstrap = React.useCallback(async (deferUnlock: boolean): Promise<ProviderStatus> => {
    const run = ++runRef.current
    setState((s) => ({ ...s, status: 'loading', message: null }))
    try {
      const result = await bootstrapEncryption({ deferUnlock })
      if (run !== runRef.current) return result.status
      setState((s) => ({
        status: result.status,
        user: result.user,
        message: result.notice ?? null,
        readyEpoch: result.status === 'ready' ? s.readyEpoch + 1 : s.readyEpoch,
      }))
      return result.status
    } catch (err) {
      if (err instanceof StaleEnrollmentError) {
        // auth was cleared mid-bootstrap; the clear handler already moved
        // us to signed_out.
        return 'signed_out'
      }
      if (run === runRef.current) {
        setState((s) => ({
          ...s,
          status: 'error',
          user: auth.getUser(),
          message: err instanceof Error ? err.message : 'Could not set up encryption.',
        }))
      }
      return 'error'
    }
  }, [])

  // Re-created when the page moves onto or off a share page, which re-runs
  // the bootstrap below: leaving a share page loads the key held back there.
  const refresh = React.useCallback(() => runBootstrap(deferUnlock), [runBootstrap, deferUnlock])
  const activate = React.useCallback(() => runBootstrap(false), [runBootstrap])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  React.useEffect(() => auth.onAuthCleared(() => {
    runRef.current += 1
    setState((s) => ({ status: 'signed_out', user: null, message: null, readyEpoch: s.readyEpoch }))
  }), [])

  // Another tab unlocked: a locked tab picks the stored key up.
  const isLocked = state.status === 'locked'
  React.useEffect(() => {
    if (!isLocked) return
    const channel = openSessionChannel()
    if (!channel) return
    channel.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: unknown } | null)?.type === 'unlocked') void refresh()
    }
    return () => channel.close()
  }, [isLocked, refresh])

  const unlock = React.useCallback(
    async (sessionKey: PinSessionKey) => {
      const user = state.user ?? auth.getUser()
      if (!user) return refresh()
      try {
        const stored = await unlockWithSessionKey(user, sessionKey)
        if (stored) {
          const channel = openSessionChannel()
          channel?.postMessage({ type: 'unlocked' })
          channel?.close()
        }
      } catch (err) {
        if (err instanceof StaleEnrollmentError) return 'signed_out'
        throw err
      }
      return runBootstrap(false)
    },
    [state.user, refresh, runBootstrap],
  )

  const signOut = React.useCallback(async () => {
    await api.signOut()
  }, [])

  const value = React.useMemo<EncryptionContextValue>(
    () => ({ ...state, refresh, unlock, activate, signOut }),
    [state, refresh, unlock, activate, signOut],
  )

  return <EncryptionContext.Provider value={value}>{children}</EncryptionContext.Provider>
}

export function useEncryption(): EncryptionContextValue {
  const ctx = React.useContext(EncryptionContext)
  if (!ctx) throw new Error('useEncryption must be used inside <EncryptionProvider>')
  return ctx
}
