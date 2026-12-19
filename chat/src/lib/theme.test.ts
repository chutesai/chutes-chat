import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  THEME_COLOR,
  THEME_COOKIE,
  applyThemeMode,
  currentResolvedTheme,
  parseThemeMode,
  readThemeCookie,
  resolveTheme,
  subscribeTheme,
} from './theme'

function mockSystemDark(dark: boolean) {
  const listeners = new Set<(e: MediaQueryListEvent) => void>()
  const query = {
    matches: dark,
    addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
  }
  vi.spyOn(window, 'matchMedia').mockImplementation(() => query as unknown as MediaQueryList)
  return {
    change(next: boolean) {
      query.matches = next
      for (const fn of listeners) fn({ matches: next } as MediaQueryListEvent)
    },
    listeners,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.cookie = `${THEME_COOKIE}=; Max-Age=0; Path=/`
  delete document.documentElement.dataset.theme
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove())
})

describe('theme', () => {
  it('parses only known modes', () => {
    expect(parseThemeMode('dark')).toBe('dark')
    expect(parseThemeMode('system')).toBe('system')
    expect(parseThemeMode('sepia')).toBeNull()
    expect(parseThemeMode(undefined)).toBeNull()
  })

  it('resolves system from the OS preference', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
  })

  it('sets data-theme, color-scheme and theme-color, and remembers the mode in a cookie', () => {
    mockSystemDark(false)
    const meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.append(meta)
    applyThemeMode('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(meta.content).toBe(THEME_COLOR.dark)
    expect(readThemeCookie()).toBe('dark')
    expect(document.cookie).toContain(`${THEME_COOKIE}=dark`)
    applyThemeMode('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(meta.content).toBe(THEME_COLOR.light)
    expect(currentResolvedTheme()).toBe('light')
  })

  it('follows the OS while the mode is system, and stops when another mode is chosen', () => {
    const system = mockSystemDark(true)
    const seen: string[] = []
    const unsubscribe = subscribeTheme(() => seen.push(document.documentElement.dataset.theme!))
    applyThemeMode('system')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(readThemeCookie()).toBe('system')
    system.change(false)
    expect(document.documentElement.dataset.theme).toBe('light')
    applyThemeMode('dark')
    expect(system.listeners.size).toBe(0)
    system.change(false)
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(seen).toEqual(['dark', 'light', 'dark'])
    unsubscribe()
  })
})
