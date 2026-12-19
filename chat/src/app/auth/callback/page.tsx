import React from 'react'
import { Link, useRouter, useSearchParams } from '@/lib/nav'
import { ACCOUNT_DELETED_PAGE } from '@/lib/api-paths'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import { signInErrorMessage } from '@/lib/sign-in-errors'
import { completeStepUp, takeStepUpPurpose } from '@/lib/step-up'
import { useEncryption } from '@/components/encryption-provider'
import { Card, ErrorText, FullPageMessage } from '@/components/ui'

type Phase =
  | { kind: 'working'; deleting?: boolean }
  /** `deleting`: the chat account's deletion failed (the account and the session are as they were). */
  | { kind: 'error'; message: string; deleting?: boolean }

/**
 * Where the site's Sign in with Chutes comes back. The backend has already checked the OAuth
 * state (its sealed state cookie: the login-CSRF check), exchanged the code, created the chat account of a new Chutes
 * account and set the session cookie; this page finishes in the browser:
 *   - `?step_up=<purpose>`: a fresh sign-in for a destructive operation this browser started; the operation
 *     it was for (PIN reset, or deleting the chat account) runs at once;
 *   - `?error=<code>`: a fixed sentence;
 *   - otherwise a sign-in: the EncryptionProvider decides where to go (PIN setup for a new account, where setting the
 *     PIN accepts the terms; PIN unlock; or the chats).
 */
function CallbackHandler() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { refresh } = useEncryption()
  const [phase, setPhase] = React.useState<Phase>({ kind: 'working' })
  // The step-up marker is single-use; StrictMode's double effect run must not consume it twice.
  const startedRef = React.useRef(false)

  const finish = React.useCallback(async () => {
    const next = await refresh()
    if (next === 'error' || next === 'loading') {
      setPhase({ kind: 'error', message: 'Signed in, but encryption setup failed. Reload to try again.' })
      return
    }
    router.replace(routeForStatus(next))
  }, [refresh, router])

  React.useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    const error = searchParams.get('error')
    const stepUp = searchParams.get('step_up')
    // Drop the query from the address bar and history.
    window.history.replaceState({}, '', '/auth/callback/')

    if (error) {
      // A refused step-up comes back with its purpose: what this browser started is over.
      const refused = stepUp !== null ? takeStepUpPurpose(stepUp) : null
      setPhase({ kind: 'error', message: signInErrorMessage(error), deleting: refused === 'account_delete' })
      return
    }
    if (stepUp !== null) {
      // Only an operation this browser started (and nothing for a crafted link).
      const purpose = takeStepUpPurpose(stepUp)
      if (purpose !== 'pin_reset' && purpose !== 'account_delete') {
        setPhase({ kind: 'error', message: 'There’s nothing to confirm here any more. Please start again.' })
        return
      }
      const deleting = purpose === 'account_delete'
      if (deleting) setPhase({ kind: 'working', deleting })
      void (async () => {
        try {
          const outcome = await completeStepUp(purpose)
          if (outcome.kind === 'pin_reset') {
            await finish()
            return
          }
          if (outcome.kind === 'account_deleted') {
            router.replace(ACCOUNT_DELETED_PAGE)
            return
          }
          setPhase({ kind: 'error', message: 'Confirmed with Chutes, but there was nothing to finish here.' })
        } catch (err) {
          setPhase({ kind: 'error', deleting, message: err instanceof Error ? err.message : 'The Chutes confirmation failed.' })
        }
      })()
      return
    }
    void finish().catch((err) => {
      setPhase({ kind: 'error', message: err instanceof Error ? err.message : 'Chutes sign-in failed' })
    })
  }, [searchParams, finish, router])

  if (phase.kind === 'working') return <FullPageMessage>{phase.deleting ? 'Deleting your chat account…' : 'Signing you in…'}</FullPageMessage>

  if (phase.deleting) {
    return (
      <Card title="Your chat account was not deleted">
        <ErrorText>{phase.message}</ErrorText>
        <Link href="/" className="text-sm text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent">Back to Chutes Chat</Link>
      </Card>
    )
  }

  return (
    <Card title="Sign-in failed">
      <ErrorText>{phase.message}</ErrorText>
      <Link href="/signin/" className="text-sm text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent">Back to sign in</Link>
    </Card>
  )
}

export default function AuthCallbackPage() {
  return <CallbackHandler />
}
