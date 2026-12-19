import React from 'react'
import { useRouter } from '@/lib/nav'
import { StatusGate } from '@/components/status-gate'
import { DialogProvider } from '@/components/dialogs'
import { ChatApp } from '@/components/chat/chat-app'
import { FullPageMessage } from '@/components/ui'
import { peekPendingShare } from '@/lib/pending-share'

/**
 * Back from signing in to copy a shared chat ("Continue in your account"):
 * return to the share, whose viewer picks the key up from sessionStorage.
 */
function ChatOrPendingShare() {
  const router = useRouter()
  const [pending] = React.useState(() => peekPendingShare())
  React.useEffect(() => {
    if (pending) router.replace(`/s/${encodeURIComponent(pending.shareId)}`)
  }, [pending, router])
  if (pending) return <FullPageMessage>Opening the shared chat…</FullPageMessage>
  return (
    <DialogProvider>
      <ChatApp />
    </DialogProvider>
  )
}

/** The chat app, once signed in and unlocked (otherwise the gate routes to sign-in / PIN). */
export default function HomePage() {
  return (
    <StatusGate allow={['ready']}>
      <ChatOrPendingShare />
    </StatusGate>
  )
}
