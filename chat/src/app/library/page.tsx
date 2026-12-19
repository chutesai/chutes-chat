import { StatusGate } from '@/components/status-gate'
import { DialogProvider } from '@/components/dialogs'
import { LibraryPage } from '@/components/library/library-page'

/** Every stored file (attachments and generated images), decrypted in the browser. */
export default function LibraryRoute() {
  return (
    <StatusGate allow={['ready']}>
      <DialogProvider>
        <LibraryPage />
      </DialogProvider>
    </StatusGate>
  )
}
