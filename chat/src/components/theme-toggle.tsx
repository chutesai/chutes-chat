import React from 'react'
import { Moon, Sun } from 'lucide-react'
import {
  applyThemeMode,
  currentResolvedTheme,
  currentThemeMode,
  subscribeTheme,
  type ResolvedTheme,
  type ThemeMode,
} from '@/lib/theme'

function useResolvedTheme(): ResolvedTheme {
  // The server can't know a "system" theme: render the light icon first,
  // then the real one after hydration.
  return React.useSyncExternalStore(subscribeTheme, currentResolvedTheme, () => 'light')
}

/**
 * Pins the theme on every page: the chat Worker set `data-theme` from
 * the cookie (or none for "system"); this resolves "system" and
 * follows the OS setting. The chat shell re-applies the account's saved
 * theme once its settings load.
 */
export function ThemeSync() {
  React.useEffect(() => {
    applyThemeMode(currentThemeMode())
  }, [])
  return null
}

/**
 * The square sun/moon button (as on chutes.ai): switches between light and
 * dark. `onChange` saves the choice (the chat shell stores it with the
 * Appearance settings); signed-out pages only keep it in this browser.
 */
export function ThemeToggle({ onChange, className = '' }: { onChange?: (mode: ThemeMode) => void; className?: string }) {
  const theme = useResolvedTheme()
  const next: ResolvedTheme = theme === 'dark' ? 'light' : 'dark'
  const label = next === 'dark' ? 'Switch to dark theme' : 'Switch to light theme'
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-testid="theme-toggle"
      onClick={() => {
        applyThemeMode(next)
        onChange?.(next)
      }}
      className={`inline-flex h-8 w-8 shrink-0 items-center justify-center border border-border text-fg transition-colors hover:border-boundary hover:bg-surface ${className}`}
    >
      {theme === 'dark' ? <Sun className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" /> : <Moon className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
    </button>
  )
}
