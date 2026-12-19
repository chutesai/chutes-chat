import React from 'react'
import { useRouter } from '@/lib/nav'
import * as api from '@/lib/api'
import { ACCOUNT_DELETED_PAGE } from '@/lib/api-paths'
import { beginStepUp, deleteAccountWithStepUp, takeStepUpPurpose } from '@/lib/step-up'
import { Button, ErrorText, Modal, SmallButton } from './ui'

/** How long the browser gets to leave for Chutes before the dialog works again (a navigation the user stopped). */
export const LEAVE_TIMEOUT_MS = 15_000

/**
 * "Delete chat account": the action (in the settings panel and on the unlock page), its confirmation and the
 * deletion.
 *
 * Confirming stops what is still generating, then asks Chutes to confirm it is the user (a step-up sign-in, as a PIN
 * reset does). Outside test mode the browser leaves for Chutes and the callback page finishes the deletion; in test
 * mode it runs here. The server deletes everything the chat stores for the account and ends its sessions; this
 * browser clears what it kept and shows the account-deleted page. The Chutes account and its balance stay.
 *
 * Once confirmed, the dialog stays until the deletion has run or failed: Escape and the backdrop do nothing then.
 * Whenever the dialog is given back or removed before the browser has left for Chutes (the panel it is in was closed,
 * the navigation never happened, the browser came back to the page as it was left), the deletion is called off: a
 * return from Chutes after that finds nothing to finish.
 */
export function DeleteAccountButton({ disabled = false }: { disabled?: boolean }) {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const mounted = React.useRef(false)
  // Set while the browser is on its way to Chutes.
  const leaving = React.useRef<number | null>(null)

  /** Call the deletion off: a return from Chutes finds nothing this browser started, and calls may run again. */
  const callOff = React.useCallback(() => {
    if (leaving.current !== null) window.clearTimeout(leaving.current)
    leaving.current = null
    takeStepUpPurpose(null)
    api.resumeRelayCalls()
  }, [])

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // Removed while the browser had not left yet.
      if (leaving.current !== null) callOff()
    }
  }, [callOff])

  // Escape belongs to this dialog while it is open: it closes the dialog (not while the deletion runs), and never the
  // settings panel behind it, whose own Escape handler skips a key that was handled.
  React.useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open])

  // The browser came back to this page as it was left: the dialog works again, for a new confirmation.
  React.useEffect(() => {
    if (!busy) return
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      callOff()
      setBusy(false)
    }
    window.addEventListener('pageshow', restored)
    return () => window.removeEventListener('pageshow', restored)
  }, [busy, callOff])

  const close = () => {
    if (busy) return
    setOpen(false)
    setError(null)
  }

  /** The dialog was removed while the deletion was starting: stop here, and let calls run again. */
  const abandoned = () => {
    if (mounted.current) return false
    api.resumeRelayCalls()
    return true
  }

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.cancelRunningCalls()
      if (abandoned()) return
      const started = await beginStepUp('account_delete')
      if (started.kind === 'redirect') {
        // On the way to Chutes: the callback page deletes the account when the browser comes back.
        if (!mounted.current) {
          callOff()
          return
        }
        // A navigation that has not happened by then is called off, and the dialog works again.
        leaving.current = window.setTimeout(() => {
          callOff()
          if (mounted.current) setBusy(false)
        }, LEAVE_TIMEOUT_MS)
        return
      }
      if (abandoned()) return
      await deleteAccountWithStepUp()
      router.replace(ACCOUNT_DELETED_PAGE)
    } catch (err) {
      // Nothing was deleted: calls may start again.
      api.resumeRelayCalls()
      if (!mounted.current) return
      setError(err instanceof Error ? err.message : 'Failed to delete your chat account')
      setBusy(false)
    }
  }

  return (
    <>
      <Button variant="danger-link" onClick={() => setOpen(true)} disabled={disabled} data-testid="delete-account">
        Delete chat account
      </Button>
      <Modal isOpen={open} onClose={close} title="Delete chat account" testId="delete-account-dialog">
        <div className="space-y-4 p-5">
          <p className="text-sm leading-relaxed text-reading">
            This deletes your chats, files, shared links, settings and PIN. It cannot be undone.
          </p>
          <p className="text-sm leading-relaxed text-reading">Your Chutes account and balance are not affected.</p>
          <ErrorText>{error}</ErrorText>
          <div className="flex justify-end gap-2">
            <SmallButton onClick={close} disabled={busy}>Cancel</SmallButton>
            <SmallButton variant="danger" onClick={() => void confirm()} disabled={busy} aria-busy={busy} data-testid="delete-account-confirm">
              {busy ? 'Deleting…' : 'Delete chat account'}
            </SmallButton>
          </div>
        </div>
      </Modal>
    </>
  )
}
