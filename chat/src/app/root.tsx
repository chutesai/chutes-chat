import React from 'react'
import { EncryptionProvider } from '@/components/encryption-provider'
import { PwaManager } from '@/components/pwa-manager'
import { ThemeSync } from '@/components/theme-toggle'
import { FullPageMessage } from '@/components/ui'
import { Link, usePathname } from '@/lib/nav'
import { captureRequestedModel } from '@/lib/requested-model'
import { shareIdFromPath } from '@/lib/share-path'

// `/?model=<id>` (a "Chat with this model" link): kept for the chat app before any page redirects to sign-in or the
// PIN (lib/requested-model.ts).
captureRequestedModel()

/**
 * The app's root layout and router: every page of chat.chutes.ai renders this one React root
 * (chat/src/layouts/ChatShell.astro), which draws the page for the current path. Moving between pages is a history
 * entry (lib/nav.ts), so the session and the unlocked key stay in memory.
 *
 * Each page's code loads on demand, so the sign-in page doesn't download the chat engine.
 */

const HomePage = React.lazy(() => import('./page'))
const LibraryRoute = React.lazy(() => import('./library/page'))
const SetupPinPage = React.lazy(() => import('./setup-pin/page'))
const UnlockPage = React.lazy(() => import('./unlock/page'))
const SignInPage = React.lazy(() => import('./signin/page'))
const AuthCallbackPage = React.lazy(() => import('./auth/callback/page'))
const SharedChatPage = React.lazy(() => import('./s/page'))
const AccountDeletedPage = React.lazy(() => import('./account-deleted/page'))

/** The page for a path; paths end with a slash, as the static build serves them. */
export type PageKey = 'home' | 'library' | 'setup-pin' | 'unlock' | 'signin' | 'callback' | 'account-deleted' | 'share' | 'not-found'

export function pageFor(pathname: string): PageKey {
  const path = pathname.endsWith('/') ? pathname : `${pathname}/`
  switch (path) {
    case '/': return 'home'
    case '/library/': return 'library'
    case '/setup-pin/': return 'setup-pin'
    case '/unlock/': return 'unlock'
    case '/signin/': return 'signin'
    case '/auth/callback/': return 'callback'
    case '/account-deleted/': return 'account-deleted'
    default: return shareIdFromPath(pathname) ? 'share' : 'not-found'
  }
}

function NotFound() {
  return (
    <FullPageMessage>
      <div className="max-w-sm space-y-3 text-center">
        <p className="eyebrow">Not found</p>
        <p className="text-fg">There is no page here.</p>
        <p><Link href="/" className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent">Go to Chutes Chat</Link></p>
      </div>
    </FullPageMessage>
  )
}

function Page({ pathname }: { pathname: string }) {
  switch (pageFor(pathname)) {
    case 'home': return <HomePage />
    case 'library': return <LibraryRoute />
    case 'setup-pin': return <SetupPinPage />
    case 'unlock': return <UnlockPage />
    case 'signin': return <SignInPage />
    case 'callback': return <AuthCallbackPage />
    case 'account-deleted': return <AccountDeletedPage />
    case 'share': return <SharedChatPage pathname={pathname} />
    case 'not-found': return <NotFound />
  }
}

export function ChatRoot() {
  const pathname = usePathname()
  return (
    <React.StrictMode>
      <ThemeSync />
      <EncryptionProvider>
        <React.Suspense fallback={<FullPageMessage>Loading…</FullPageMessage>}>
          <Page pathname={pathname} />
        </React.Suspense>
      </EncryptionProvider>
      <PwaManager />
    </React.StrictMode>
  )
}

export default ChatRoot
