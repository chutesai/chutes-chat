import React from 'react'
import { Download, RefreshCw, X } from 'lucide-react'
import { config } from '@/lib/config'

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const INSTALL_DISMISSED_KEY = 'chutes_chat_install_hint_dismissed'
const UPDATE_CHECK_MS = 60 * 60 * 1000

/**
 * Production builds register the service worker; `astro dev` doesn't (its
 * modules aren't content-hashed, and a cache there would only get in the
 * way). PUBLIC_CHAT_ENABLE_SW=true forces it on for local checks.
 */
export function serviceWorkerEnabled(): boolean {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false
  return import.meta.env.PROD || import.meta.env.PUBLIC_CHAT_ENABLE_SW === 'true'
}

/**
 * The worker script URL carries this build's id: its caches are named after
 * it (and purged when another build activates), and a new build is a new
 * script URL, so the browser installs it as an update.
 */
export function serviceWorkerUrl(buildId: string = config.BUILD_ID): string {
  return `/sw.js?v=${encodeURIComponent(buildId)}`
}

interface ScriptUrlPolicy {
  createScriptURL: (input: string) => unknown
}

interface TrustedTypesLike {
  createPolicy: (name: string, rules: { createScriptURL: (input: string) => string }) => ScriptUrlPolicy
}

/** Trusted Types policy name for the worker registration (listed in lib/csp.ts). */
export const SW_TRUSTED_TYPES_POLICY = 'sw-register'
const SW_URL_PATTERN = /^\/sw\.js\?v=[A-Za-z0-9._%-]{1,192}$/

let swPolicy: ScriptUrlPolicy | null | undefined

/**
 * `register()` is a Trusted Types sink: hand it the URL through a policy
 * that only ever accepts this app's own worker script.
 */
function trustedServiceWorkerUrl(url: string): string {
  const tt = (window as unknown as { trustedTypes?: TrustedTypesLike }).trustedTypes
  if (!tt) return url
  if (swPolicy === undefined) {
    try {
      swPolicy = tt.createPolicy(SW_TRUSTED_TYPES_POLICY, {
        createScriptURL: (input) => {
          if (!SW_URL_PATTERN.test(input)) throw new TypeError('Unexpected service worker URL')
          return input
        },
      })
    } catch {
      swPolicy = null
    }
  }
  return swPolicy ? (swPolicy.createScriptURL(url) as string) : url
}

/** Test hook: forget the policy. */
export function _resetServiceWorkerPolicyForTests(): void {
  swPolicy = undefined
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.('(display-mode: standalone)').matches
    || (navigator as unknown as { standalone?: boolean }).standalone === true
}

function isMobile(): boolean {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.('(max-width: 768px)').matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
}

function isIos(): boolean {
  return typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent)
}

function installHintDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * The PWA lifecycle: registers /sw.js (the offline shell only; see
 * public/sw.js), offers a reload when a new version is waiting (never
 * swaps the app under the user mid-chat), and a quiet, dismissible install
 * hint on phones.
 */
export function PwaManager() {
  const [waiting, setWaiting] = React.useState<ServiceWorker | null>(null)
  const [installEvent, setInstallEvent] = React.useState<BeforeInstallPromptEvent | null>(null)
  const [iosHint, setIosHint] = React.useState(false)
  const reloading = React.useRef(false)

  React.useEffect(() => {
    if (!serviceWorkerEnabled()) return
    let cancelled = false
    let registration: ServiceWorkerRegistration | null = null
    const watch = (worker: ServiceWorker | null) => {
      if (!worker) return
      const check = () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller && !cancelled) setWaiting(worker)
      }
      check()
      worker.addEventListener('statechange', check)
    }
    const onControllerChange = () => {
      if (reloading.current) window.location.reload()
    }
    const checkForUpdate = () => {
      void registration?.update().catch(() => {})
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkForUpdate()
    }
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)
    document.addEventListener('visibilitychange', onVisible)
    const interval = setInterval(checkForUpdate, UPDATE_CHECK_MS)
    navigator.serviceWorker.register(trustedServiceWorkerUrl(serviceWorkerUrl()), { scope: '/', updateViaCache: 'none' })
      .then((reg) => {
        if (cancelled) return
        registration = reg
        // Registering brings this page's own build, whose worker waits for the old one's tabs to close. Only one found later is news.
        const own = reg.installing ?? reg.waiting
        reg.addEventListener('updatefound', () => { if (reg.installing !== own) watch(reg.installing) })
      })
      .catch((err) => console.warn('Service worker registration failed:', err))
    return () => {
      cancelled = true
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
    }
  }, [])

  React.useEffect(() => {
    // No install nudges in the e2e/test-mode build (they'd cover the composer).
    if (config.TEST_MODE || isStandalone() || installHintDismissed()) return
    const onPrompt = (event: Event) => {
      event.preventDefault()
      if (isMobile()) setInstallEvent(event as BeforeInstallPromptEvent)
    }
    const onInstalled = () => setInstallEvent(null)
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    // iOS Safari has no install prompt: say where the option is, once.
    const timer = isIos() ? setTimeout(() => setIosHint(true), 4000) : null
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
      if (timer) clearTimeout(timer)
    }
  }, [])

  const dismissInstall = () => {
    setInstallEvent(null)
    setIosHint(false)
    try {
      localStorage.setItem(INSTALL_DISMISSED_KEY, '1')
    } catch {
      // storage unavailable
    }
  }

  const install = async () => {
    if (!installEvent) return
    try {
      await installEvent.prompt()
      await installEvent.userChoice
    } finally {
      dismissInstall()
    }
  }

  return (
    <>
      {waiting ? (
        <div role="status" className="fixed left-1/2 top-3 z-[70] flex -translate-x-1/2 items-center gap-2 border border-border bg-elevated px-3 py-1.5 text-xs text-fg shadow-[0_14px_32px_-22px_rgb(0_0_0/0.55)]" data-testid="update-prompt">
          A new version is available.
          <button
            type="button"
            className="inline-flex items-center gap-1 bg-action px-2 py-0.5 text-action-fg hover:bg-action-hover"
            onClick={() => {
              // Another tab let it take over already: nothing would change here any more.
              if (waiting.state !== 'installed') return window.location.reload()
              reloading.current = true
              waiting.postMessage({ type: 'SKIP_WAITING' })
            }}
          >
            <RefreshCw className="h-3 w-3" /> Reload
          </button>
          <button type="button" aria-label="Later" className="text-muted hover:text-fg" onClick={() => setWaiting(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}
      {installEvent || iosHint ? (
        <div role="status" className="fixed bottom-24 left-1/2 z-[65] flex -translate-x-1/2 items-center gap-2 border border-border bg-elevated px-3 py-1.5 text-xs text-muted md:hidden" data-testid="install-hint">
          {installEvent ? (
            <button type="button" onClick={() => void install()} className="inline-flex items-center gap-1 text-fg">
              <Download className="h-3.5 w-3.5" /> Install Chutes Chat
            </button>
          ) : (
            <span>Install: Share, then “Add to Home Screen”</span>
          )}
          <button type="button" aria-label="Dismiss install hint" onClick={dismissInstall} className="hover:text-fg">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}
    </>
  )
}
