import React from 'react'
import { useRouter } from '@/lib/nav'
import { routeForStatus, type EncryptionStatus } from '@/lib/encryption-bootstrap'
import { useEncryption } from './encryption-provider'
import { Button, FullPageMessage } from './ui'

/**
 * Renders children only in the statuses a page handles; otherwise sends the
 * user to the page that owns their current status (sign-in, PIN setup,
 * unlock, or the chat shell).
 */
export function StatusGate({ allow, children }: { allow: EncryptionStatus[]; children: React.ReactNode }) {
  const { status, message, refresh } = useEncryption()
  const router = useRouter()
  const allowed = status !== 'loading' && status !== 'error' && allow.includes(status)

  React.useEffect(() => {
    if (status === 'loading' || status === 'error' || allow.includes(status)) return
    router.replace(routeForStatus(status))
  }, [status, allow, router])

  if (status === 'error') {
    return (
      <FullPageMessage>
        <div className="max-w-sm space-y-3 text-center">
          <p role="alert" className="text-danger">{message || 'Something went wrong.'}</p>
          <Button variant="secondary" onClick={() => void refresh()}>Try again</Button>
        </div>
      </FullPageMessage>
    )
  }
  if (!allowed) return <FullPageMessage>Loading…</FullPageMessage>
  return <>{children}</>
}
