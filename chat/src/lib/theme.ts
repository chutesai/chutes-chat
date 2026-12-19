/**
 * Light / dark / system theme (the Appearance setting, `chat_ui_settings.theme`).
 *
 * The brand palette lives in styles/globals.css, switched by `data-theme` on
 * <html> (as on chutes.ai). The choice is mirrored into a cookie so the
 * chat Worker can set the right `data-theme` and theme-color on the first
 * byte, before any script runs (no flash, no inline script; signed-out
 * pages have no settings to read). "system" renders without `data-theme`:
 * the stylesheet's prefers-color-scheme rule picks the palette, and the
 * client then pins the resolved value and follows changes.
 *
 * The cookie holds only "light", "dark" or "system": nothing about the
 * user, and the Worker never reads it except to pick the palette (it never
 * reaches the API).
 * Clear-Site-Data on sign-out ("cache", "storage") leaves it in place, so
 * the sign-in page keeps the last theme.
 */

export type ThemeMode = 'dark' | 'light' | 'system'
export type ResolvedTheme = 'dark' | 'light'

export const DEFAULT_THEME_MODE: ThemeMode = 'system'
export const THEME_COOKIE = 'chutes_chat_theme'

/** --paper of each theme: the browser chrome colour (theme-color). */
export const THEME_COLOR: Record<ResolvedTheme, string> = { light: '#f3f0e8', dark: '#191e23' }

export function parseThemeMode(value: unknown): ThemeMode | null {
  return value === 'dark' || value === 'light' || value === 'system' ? value : null
}

/** The theme stored in this browser's cookie, or null. */
export function readThemeCookie(): ThemeMode | null {
  if (typeof document === 'undefined') return null
  const match = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${THEME_COOKIE}=`))
  return match ? parseThemeMode(match.slice(THEME_COOKIE.length + 1)) : null
}

function writeThemeCookie(mode: ThemeMode) {
  if (typeof document === 'undefined') return
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${THEME_COOKIE}=${mode}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
}

export function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean = systemPrefersDark()): ResolvedTheme {
  if (mode === 'system') return prefersDark ? 'dark' : 'light'
  return mode
}

// ---------------------------------------------------------------------------
// Applying the theme (client)
// ---------------------------------------------------------------------------

let currentMode: ThemeMode | null = null
let detachSystemListener: (() => void) | null = null
const listeners = new Set<() => void>()

function paint(theme: ResolvedTheme) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.colorScheme = theme
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = THEME_COLOR[theme]
  }
  for (const listener of listeners) listener()
}

/**
 * Apply a theme mode to this document and remember it in the cookie.
 * "system" follows the OS setting until another mode is applied.
 */
export function applyThemeMode(mode: ThemeMode): void {
  if (typeof document === 'undefined') return
  currentMode = mode
  writeThemeCookie(mode)
  detachSystemListener?.()
  detachSystemListener = null
  if (mode === 'system' && typeof window.matchMedia === 'function') {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => paint(e.matches ? 'dark' : 'light')
    query.addEventListener?.('change', onChange)
    detachSystemListener = () => query.removeEventListener?.('change', onChange)
  }
  paint(resolveTheme(mode))
}

/** The mode last applied in this document (or the cookie's, or the default). */
export function currentThemeMode(): ThemeMode {
  return currentMode ?? readThemeCookie() ?? DEFAULT_THEME_MODE
}

/** The theme on <html> right now. */
export function currentResolvedTheme(): ResolvedTheme {
  if (typeof document === 'undefined') return 'light'
  const attr = document.documentElement.dataset.theme
  if (attr === 'dark' || attr === 'light') return attr
  return resolveTheme(currentThemeMode())
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
