import React from 'react'

/**
 * In-app navigation over `location` and `history`.
 *
 * Every chat page is the same React root (app/root.tsx), which draws the page for the current path. Moving between
 * pages is a history entry, not a page load: the unlocked data key stays in this tab's memory (lib/encryption.ts),
 * including when this browser could not keep it in IndexedDB. A direct load or a reload of any page fetches that page's
 * HTML, which starts the same root.
 *
 * Paths end with a slash (`/signin/`, `/s/<id>`): the static build serves `<page>/index.html`.
 */

type Listener = () => void
const listeners = new Set<Listener>()
let listening = false

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  if (!listening && typeof window !== 'undefined') {
    listening = true
    window.addEventListener('popstate', notify)
  }
  return () => {
    listeners.delete(listener)
  }
}

/** Go to `href`: another page of this app is a history entry; anything else (another origin, `/api/`) is a page load. */
export function navigate(href: string, options: { replace?: boolean; scroll?: boolean } = {}): void {
  if (typeof window === 'undefined') return
  const url = new URL(href, window.location.href)
  if (url.origin !== window.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/clear-site-data')) {
    if (options.replace) window.location.replace(url.href)
    else window.location.assign(url.href)
    return
  }
  const target = url.pathname + url.search + url.hash
  if (options.replace) window.history.replaceState(null, '', target)
  else window.history.pushState(null, '', target)
  if (options.scroll !== false && !url.hash) window.scrollTo?.(0, 0)
  notify()
}

/** The current path (it changes on navigate() and on back/forward). */
export function usePathname(): string {
  return React.useSyncExternalStore(subscribe, () => window.location.pathname, () => '/')
}

/** The current query (read-only). */
export function useSearchParams(): URLSearchParams {
  const search = React.useSyncExternalStore(subscribe, () => window.location.search, () => '')
  return React.useMemo(() => new URLSearchParams(search), [search])
}

export interface AppRouter {
  push(href: string): void
  replace(href: string): void
  back(): void
}

const router: AppRouter = {
  push: (href) => navigate(href),
  replace: (href) => navigate(href, { replace: true }),
  back: () => window.history.back(),
}

/** The router (one object, so effects that depend on it don't re-run). */
export function useRouter(): AppRouter {
  return router
}

type AnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }

/**
 * A link to a page of this app: a plain `<a>`, so it opens in a new tab and can be copied, and a plain left click
 * moves in-app without a page load.
 */
export function Link({ href, onClick, target, ...rest }: AnchorProps): React.ReactElement {
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (event.defaultPrevented) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (target && target !== '_self') return
    const url = new URL(href, window.location.href)
    if (url.origin !== window.location.origin) return
    event.preventDefault()
    navigate(url.pathname + url.search + url.hash)
  }
  return React.createElement('a', { ...rest, href, target, onClick: handleClick })
}

/** Test hook: tell subscribers the location changed (jsdom's history calls don't fire popstate). */
export function notifyLocationChange(): void {
  notify()
}
