import React from 'react'
import { useRouter } from '@/lib/nav'
import * as api from '@/lib/api'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import { pinKdfFromResponse } from '@/lib/pin-kdf'
import { verifyPinZeroKnowledge } from '@/lib/session-key'
import { beginStepUp, resetPinWithStepUp } from '@/lib/step-up'
import { DeleteAccountButton } from '@/components/delete-account'
import { chatsWithVideos, SIGN_OUT_WARNING } from '@/lib/pending-video-jobs'
import { useEncryption } from '@/components/encryption-provider'
import { StatusGate } from '@/components/status-gate'
import { Button, Card, ErrorText, Notice, Spinner, TextInput } from '@/components/ui'

/**
 * PIN unlock for returning users. The PIN is checked in the browser against
 * the server's encrypted known value, with the account's KDF (Argon2id, or
 * PBKDF2 for accounts set up before it); on success the derived session key
 * unwraps the account's data key, which this browser keeps (non-extractable)
 * instead of the PIN key.
 *
 * "Forgot PIN?" erases the account's encrypted data, so it first asks
 * Chutes to confirm it's really the user (a step-up sign-in).
 */
function UnlockForm() {
  const router = useRouter()
  const { user, message, unlock, signOut, refresh } = useEncryption()
  const [pin, setPin] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [isVerifying, setIsVerifying] = React.useState(false)
  const [isResetting, setIsResetting] = React.useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (pin.length < 4) {
      setError('PIN must be at least 4 characters')
      return
    }
    setIsVerifying(true)
    setError(null)
    try {
      const data = await api.getPinVerifyData()
      if (!data.pin_salt || !data.test_ciphertext || !data.test_iv) {
        setError('PIN verification data is missing for this account.')
        return
      }
      const sessionKey = await verifyPinZeroKnowledge(
        data.chutes_user_id,
        pin,
        data.pin_salt,
        data.test_ciphertext,
        data.test_iv,
        pinKdfFromResponse(data.pin_kdf),
      )
      if (!sessionKey) {
        setError('Incorrect PIN. Please try again.')
        return
      }
      const next = await unlock(sessionKey)
      if (next === 'error' || next === 'loading') return // StatusGate shows the error + retry
      router.replace(routeForStatus(next))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not verify your PIN')
    } finally {
      setIsVerifying(false)
    }
  }

  // Signing out forgets the video jobs kept in this browser.
  const leave = async () => {
    if (user && chatsWithVideos(user.id).size > 0 && !window.confirm(SIGN_OUT_WARNING)) return
    await signOut()
  }

  const handleReset = async () => {
    const confirmed = window.confirm(
      'Resetting your PIN permanently erases all of your encrypted chats. This cannot be undone. '
      + 'You’ll confirm it’s you with Chutes first. Continue?',
    )
    if (!confirmed) return
    setIsResetting(true)
    setError(null)
    try {
      // A fresh Chutes sign-in first. Outside test mode this leaves for
      // the IdP and /auth/callback/ finishes the reset.
      const started = await beginStepUp('pin_reset')
      if (started.kind === 'redirect') return
      // The server ended every other session and kept this browser's: the
      // local data of the old key is cleared, and the session read finds an
      // account without a PIN (/setup-pin/).
      await resetPinWithStepUp()
      const next = await refresh()
      if (next !== 'error' && next !== 'loading') router.replace(routeForStatus(next))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset your PIN')
      setIsResetting(false)
    }
  }

  return (
    <Card
      eyebrow="Encrypted chats"
      title="Unlock your chats"
      subtitle={user?.chutes_username ? <>Signed in as <span className="font-mono text-[13px] text-fg">{user.chutes_username}</span>. Your PIN unlocks the key that decrypts your chats in this browser.</> : undefined}
    >
      <Notice>{message}</Notice>
      <form onSubmit={handleSubmit} className="space-y-4">
        <TextInput
          id="unlock-pin"
          label="Encryption PIN"
          type="password"
          autoComplete="current-password"
          placeholder="Enter your PIN"
          value={pin}
          onChange={(e) => { setPin(e.target.value); setError(null) }}
          autoFocus
        />
        <ErrorText>{error}</ErrorText>
        <Button type="submit" disabled={isVerifying || isResetting || pin.length < 4} aria-busy={isVerifying}>
          {isVerifying ? <><span aria-hidden="true" className="inline-flex"><Spinner className="h-3.5 w-3.5 border-action-fg/30 border-t-action-fg" /></span> Unlocking…</> : 'Unlock'}
        </Button>
        {isVerifying ? (
          <p role="status" className="text-xs text-muted" data-testid="unlock-progress">
            Deriving your key from the PIN in this browser. This can take a few seconds on a phone.
          </p>
        ) : null}
      </form>
      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button variant="link" onClick={() => void leave()} disabled={isVerifying || isResetting}>
          Sign out
        </Button>
        <Button variant="danger-link" onClick={handleReset} disabled={isVerifying || isResetting}>
          {isResetting ? 'Resetting…' : 'Forgot PIN?'}
        </Button>
      </div>
      <div className="flex justify-end">
        <DeleteAccountButton disabled={isVerifying || isResetting} />
      </div>
    </Card>
  )
}

export default function UnlockPage() {
  return (
    <StatusGate allow={['locked']}>
      <UnlockForm />
    </StatusGate>
  )
}
