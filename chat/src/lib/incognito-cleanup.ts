/**
 * Ending an incognito chat in this page: its kept files go, with the decrypted copies and model inputs the caches
 * hold for them, and so do the files still attached in the incognito composer. Its messages go with the message
 * graph's reset (the caller's).
 */

import { forgetAttachmentContent } from './attachments'
import { auth } from './auth'
import { forgetFile } from './file-decryption'
import { dropAllIncognitoFiles, INCOGNITO_DRAFT_KEY, onIncognitoFileDropped } from './incognito'
import { clearComposerAttachments } from './stores/composerAttachmentsStore'

// A dropped file (deleted, or its chat ended) leaves the decryption cache and the model-input cache at once.
onIncognitoFileDropped((fileId) => {
  forgetFile(fileId)
  forgetAttachmentContent([fileId])
})

export function discardIncognitoData(): void {
  clearComposerAttachments(INCOGNITO_DRAFT_KEY)
  dropAllIncognitoFiles()
}

// Sign-out clears every other cache already; the kept files go with them.
if (typeof window !== 'undefined') auth.onAuthCleared(() => dropAllIncognitoFiles())
