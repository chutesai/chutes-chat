import React from 'react'
import { Link, useRouter } from '@/lib/nav'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import { accountDeletedHere } from '@/lib/step-up'
import { useEncryption } from '@/components/encryption-provider'
import { Card, FullPageMessage } from '@/components/ui'

/**
 * Where the browser lands once the chat account is deleted (components/delete-account.tsx, or the callback page after
 * the Chutes confirmation): a short notice and a way back in. Signing in again creates a new, empty chat account, as a
 * first sign-in does.
 *
 * The notice is shown only by the page that deleted the account. Any other visit (a link, a reload) says nothing
 * about an account and goes where the browser's status belongs: sign-in when signed out.
 */
function AccountDeleted() {
  const router = useRouter()
  const { status } = useEncryption()
  const deletedHere = accountDeletedHere()

  React.useEffect(() => {
    if (deletedHere || status === 'loading') return
    router.replace(status === 'error' ? '/' : routeForStatus(status))
  }, [deletedHere, status, router])

  if (!deletedHere) return <FullPageMessage>Loading…</FullPageMessage>

  return (
    <Card title="Your chat account was deleted." subtitle="Your Chutes account and balance are not affected.">
      <p className="text-sm leading-relaxed text-reading">Signing in again starts a new chat account.</p>
      <Link
        href="/signin/"
        data-testid="account-deleted-sign-in"
        className="inline-flex h-11 w-full items-center justify-center gap-2 bg-action px-4 text-sm font-medium text-action-fg transition-colors hover:bg-action-hover"
      >
        Sign in <span aria-hidden="true">›</span>
      </Link>
    </Card>
  )
}

export default function AccountDeletedPage() {
  return <AccountDeleted />
}
