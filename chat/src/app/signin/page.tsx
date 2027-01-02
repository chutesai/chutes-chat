import React from 'react'
import { navigate, useRouter, useSearchParams } from '@/lib/nav'
import * as api from '@/lib/api'
import { hotkeySignInUrl } from '@/lib/api-paths'
import { config } from '@/lib/config'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import { takePinResetNotice } from '@/lib/session-key'
import { SIGN_OUT_INCOMPLETE_MESSAGE, signInErrorMessage } from '@/lib/sign-in-errors'
import { useEncryption } from '@/components/encryption-provider'
import { Button, Card, ErrorText, Notice, TextInput } from '@/components/ui'

/** chutes.ai's sign-in page: somebody signed in there finds its sign-out on it. */
const CHUTES_ACCOUNT_PAGE = 'https://chutes.ai/sign-in/'
const LINK = 'whitespace-nowrap text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent'

/**
 * Sign-in: "Sign in with Chutes" (the only real sign-in: the site's OAuth
 * start, a top-level navigation), a link to the same for a hotkey, plus a
 * fake-user test sign-in rendered only when the frontend is built in test mode
 * (PUBLIC_CHAT_TEST_MODE=true) — the backend refuses it outside dev/test.
 */
function SignInForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { status, refresh } = useEncryption()
  // Never echo text from the URL (anyone can craft a link): a fixed sentence per code.
  const [error, setError] = React.useState<string | null>(() => {
    const code = searchParams.get('error')
    if (code) return signInErrorMessage(code)
    return api.takeSignOutIncomplete() ? SIGN_OUT_INCOMPLETE_MESSAGE : null
  })
  const [isRedirecting, setIsRedirecting] = React.useState(false)
  const [testUsername, setTestUsername] = React.useState('test-user')
  const [isTestSigningIn, setIsTestSigningIn] = React.useState(false)
  const [showResetNotice, setShowResetNotice] = React.useState(false)

  // Signed out after a PIN reset: say what happened (once). After a reset
  // this browser usually keeps its session and /setup-pin/ says it instead.
  React.useEffect(() => {
    if (status === 'signed_out' && takePinResetNotice()) setShowResetNotice(true)
  }, [status])

  // Already signed in: go wherever the current status belongs.
  React.useEffect(() => {
    if (status === 'needs_pin_setup' || status === 'locked' || status === 'ready') {
      router.replace(routeForStatus(status))
    }
  }, [status, router])

  // The site's OAuth start (same origin): it keeps the OAuth state in a sealed
  // cookie and sends the browser on to Chutes; the callback comes back to
  // /auth/callback/.
  const handleChutesSignIn = () => {
    setIsRedirecting(true)
    setError(null)
    navigate(api.chutesSignInUrl())
  }

  const handleTestSignIn = async (event: React.FormEvent) => {
    event.preventDefault()
    setIsTestSigningIn(true)
    setError(null)
    try {
      await api.testLogin(testUsername.trim() || 'test-user')
      const next = await refresh()
      if (next !== 'error' && next !== 'loading') router.replace(routeForStatus(next))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test sign-in failed')
    } finally {
      setIsTestSigningIn(false)
    }
  }

  return (
    <Card
      title="Sign in"
      subtitle="Chat with open models. Chats with TEE models are end-to-end encrypted. Chats and images are encrypted in your browser before they're stored, and every reply is billed to your Chutes balance."
    >
      <p className="text-sm leading-relaxed text-reading">
        Sign in with your Chutes account. No account yet? Create one on the Chutes sign-in page.
      </p>
      {showResetNotice ? (
        <Notice>
          Your PIN was reset and your encrypted chats were erased. Sign in again to set a new PIN.
        </Notice>
      ) : null}
      <ErrorText>{error}</ErrorText>
      <Button onClick={handleChutesSignIn} disabled={isRedirecting || isTestSigningIn}>
        {isRedirecting ? 'Redirecting to Chutes…' : <>Sign in with Chutes <span aria-hidden="true">›</span></>}
      </Button>
      <p className="text-sm">
        <a href={hotkeySignInUrl()} className={LINK}>Sign in with a hotkey</a>
      </p>
      <p className="text-sm leading-relaxed text-reading">
        To use another account, sign out at{' '}
        <a href={CHUTES_ACCOUNT_PAGE} target="_blank" rel="noopener noreferrer" className={LINK}>chutes.ai&nbsp;↗</a> first.
      </p>

      {config.TEST_MODE ? (
        <form onSubmit={handleTestSignIn} className="space-y-3 border-t border-border pt-5" aria-label="Test-mode sign-in">
          <p className="eyebrow">Test mode</p>
          <TextInput
            id="test-username"
            label="Fake Chutes username"
            value={testUsername}
            onChange={(e) => setTestUsername(e.target.value)}
            autoComplete="off"
          />
          <Button type="submit" variant="secondary" disabled={isTestSigningIn || isRedirecting}>
            {isTestSigningIn ? 'Signing in…' : 'Test-mode sign-in'}
          </Button>
        </form>
      ) : null}
    </Card>
  )
}

export default function SignInPage() {
  return <SignInForm />
}
