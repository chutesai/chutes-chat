import React from 'react'
import { useRouter } from '@/lib/nav'
import * as api from '@/lib/api'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import {
  assessPinStrength,
  loadPinStrengthEstimator,
  type PinGuessEstimator,
  type PinStrengthLevel,
} from '@/lib/pin-strength'
import { createPinTestCiphertext, takePinResetNotice } from '@/lib/session-key'
import { useEncryption } from '@/components/encryption-provider'
import { StatusGate } from '@/components/status-gate'
import { Button, Card, ErrorText, Notice, Spinner, TextInput, cn } from '@/components/ui'

const MIN_PIN_LENGTH = 4
/** The documents setting a PIN accepts (the backend records the acceptance with the PIN). */
const TERMS_URL = 'https://chutes.ai/terms/'
const PRIVACY_URL = 'https://chutes.ai/privacy/'
const LINK = 'whitespace-nowrap text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent'

const METER_SEGMENTS: Record<PinStrengthLevel, number> = { empty: 0, weak: 1, fair: 2, strong: 3 }
const METER_COLOUR: Record<PinStrengthLevel, string> = { empty: 'bg-border', weak: 'bg-danger', fair: 'bg-warning', strong: 'bg-success' }
const LABEL_COLOUR: Record<PinStrengthLevel, string> = { empty: 'text-fg', weak: 'text-danger', fair: 'text-warning', strong: 'text-success' }

/**
 * Strength guidance under the PIN field, rated on offline cracking time
 * (lib/pin-strength.ts; its dictionaries load as a separate chunk on mount).
 * Advisory only: the PIN's length is the user's choice, so nothing here
 * blocks Set PIN.
 */
function PinStrengthHint({ pin }: { pin: string }) {
  const { user } = useEncryption()
  const [estimator, setEstimator] = React.useState<PinGuessEstimator | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  React.useEffect(() => {
    let live = true
    loadPinStrengthEstimator().then(
      (loaded) => { if (live) setEstimator(loaded) },
      () => { if (live) setLoadFailed(true) },
    )
    return () => { live = false }
  }, [])
  const username = user?.chutes_username ?? ''
  const strength = assessPinStrength(pin, estimator, { userInputs: username ? [username] : [] })
  const label = strength.pending && strength.level === 'empty' && loadFailed ? 'Couldn’t check' : strength.label
  return (
    <div className="space-y-1.5 text-xs" data-testid="pin-strength" aria-live="polite">
      {strength.level !== 'empty' || strength.pending ? (
        <div className="flex items-center gap-2">
          <div className="flex flex-1 gap-1" aria-hidden="true">
            {[1, 2, 3].map((segment) => (
              <span
                key={segment}
                className={cn('h-1 flex-1', segment <= METER_SEGMENTS[strength.level] ? METER_COLOUR[strength.level] : 'bg-border')}
              />
            ))}
          </div>
          <span className="font-mono text-[11px] text-muted">
            Strength: <span className={cn('font-medium', LABEL_COLOUR[strength.level])} data-testid="pin-strength-label">{label}</span>
          </span>
        </div>
      ) : null}
      {strength.warning ? (
        <p data-testid="pin-warning" className="border-l-2 border-warning bg-warning-surface px-3 py-2 text-sm text-fg">
          {strength.warning}
        </p>
      ) : null}
      <p className="text-muted">{strength.hint}</p>
    </div>
  )
}

/**
 * First-time PIN setup. The PIN derives the key that wraps this account's
 * data key; the server only gets a salt and an encrypted known value. Then
 * the EncryptionProvider enrolls the v2 DEK and the user lands on the chat
 * list.
 */
function SetupPinForm() {
  const router = useRouter()
  const { user, refresh, unlock } = useEncryption()
  const [pin, setPin] = React.useState('')
  const [confirmPin, setConfirmPin] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [isSaving, setIsSaving] = React.useState(false)
  // Back from a PIN reset (this browser keeps its session; the encrypted data is gone).
  const [showResetNotice] = React.useState(() => takePinResetNotice())

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (pin.length < MIN_PIN_LENGTH) {
      setError(`PIN must be at least ${MIN_PIN_LENGTH} characters`)
      return
    }
    if (pin !== confirmPin) {
      setError('PINs do not match')
      return
    }
    if (!user?.chutes_user_id) {
      setError('Your account is still loading. Try again in a moment.')
      return
    }

    setIsSaving(true)
    setError(null)
    try {
      // Argon2id (lib/pin-kdf.ts), in a worker (lib/argon2.ts): about a second on a phone.
      const { testCiphertext, testIv, pinSalt, pinKdf, sessionKey } = await createPinTestCiphertext(user.chutes_user_id, pin)
      // Stores the replacement session the server mints (first-time set
      // revokes every earlier session, this one included).
      await api.setEncryptionPin({ pinSalt, testCiphertext, testIv, pinKdf })
      // Enrolls the data key and keeps it (not the PIN key) in this browser.
      const next = await unlock(sessionKey)
      if (next === 'error' || next === 'loading') return // StatusGate shows the error + retry
      router.replace(routeForStatus(next))
    } catch (err) {
      if (err instanceof api.ApiError && err.status === 409) {
        // A PIN was set from another tab or device: unlock with that one.
        const next = await refresh()
        if (next !== 'error' && next !== 'loading') router.replace(routeForStatus(next))
        return
      }
      setError(err instanceof Error ? err.message : 'Failed to set up your PIN')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Card
      eyebrow="Encryption"
      title="Create your encryption PIN"
      subtitle="Your PIN encrypts your chats in this browser before they are stored. Only you can read them."
    >
      {showResetNotice ? (
        <Notice>Your PIN was reset and your encrypted chats were erased. Set a new PIN to continue.</Notice>
      ) : null}
      <p className="border border-border bg-surface px-3 py-2 text-sm leading-relaxed text-reading">
        There is no recovery. If you forget your PIN you can reset it, but every encrypted chat is erased.
      </p>
      <form onSubmit={handleSubmit} className="space-y-4">
        <TextInput
          id="pin"
          label={`PIN (at least ${MIN_PIN_LENGTH} characters)`}
          type="password"
          autoComplete="new-password"
          value={pin}
          onChange={(e) => { setPin(e.target.value); setError(null) }}
          autoFocus
        />
        <PinStrengthHint pin={pin} />
        <TextInput
          id="confirm-pin"
          label="Confirm PIN"
          type="password"
          autoComplete="new-password"
          value={confirmPin}
          onChange={(e) => { setConfirmPin(e.target.value); setError(null) }}
        />
        <p className="text-xs text-muted" data-testid="pin-terms">
          By setting a PIN, you agree to the Chutes{' '}
          <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className={LINK}>Terms of Service</a> and{' '}
          <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className={LINK}>Privacy Policy</a>.
        </p>
        <ErrorText>{error}</ErrorText>
        <Button type="submit" disabled={isSaving || pin.length < MIN_PIN_LENGTH || !confirmPin} aria-busy={isSaving}>
          {isSaving ? <><span aria-hidden="true" className="inline-flex"><Spinner className="h-3.5 w-3.5 border-action-fg/30 border-t-action-fg" /></span> Setting up encryption…</> : 'Set PIN'}
        </Button>
        {isSaving ? (
          <p role="status" className="text-xs text-muted" data-testid="pin-setup-progress">
            Deriving your key from the PIN in this browser. This can take a few seconds on a phone.
          </p>
        ) : null}
      </form>
    </Card>
  )
}

export default function SetupPinPage() {
  return (
    <StatusGate allow={['needs_pin_setup']}>
      <SetupPinForm />
    </StatusGate>
  )
}
