/**
 * In-app navigation: pages of this app are history entries, so the session and the unlocked key stay in memory;
 * anything else is a page load.
 */

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Link, navigate, useRouter, usePathname, useSearchParams } from './nav'
import { pageFor } from '@/app/root'

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  // jsdom implements neither scrolling nor link navigation.
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('navigate', () => {
  it('moves to another page of the app as a history entry, and the hooks follow', () => {
    const path = renderHook(() => usePathname())
    const query = renderHook(() => useSearchParams())
    act(() => navigate('/library/?x=1'))
    expect(window.location.pathname).toBe('/library/')
    expect(path.result.current).toBe('/library/')
    expect(query.result.current.get('x')).toBe('1')
    const length = window.history.length
    act(() => navigate('/signin/', { replace: true }))
    expect(window.history.length).toBe(length)
    expect(path.result.current).toBe('/signin/')
  })

  it('follows back and forward', () => {
    const path = renderHook(() => usePathname())
    act(() => navigate('/unlock/'))
    act(() => {
      window.history.replaceState(null, '', '/setup-pin/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(path.result.current).toBe('/setup-pin/')
  })

  it('loads the API (the OAuth start) and other origins as pages', () => {
    const assign = vi.fn()
    const replace = vi.fn()
    vi.stubGlobal('location', { ...window.location, href: 'http://localhost/signin/', origin: 'http://localhost', assign, replace })
    navigate('/api/auth/oauth/start?next=%2Fauth%2Fcallback%2F')
    expect(assign).toHaveBeenCalledWith('http://localhost/api/auth/oauth/start?next=%2Fauth%2Fcallback%2F')
    navigate('https://chutes.ai/account/billing/', { replace: true })
    expect(replace).toHaveBeenCalledWith('https://chutes.ai/account/billing/')
  })

  it('keeps one router object (effects that depend on it don’t re-run)', () => {
    const first = renderHook(() => useRouter())
    const second = renderHook(() => useRouter())
    expect(first.result.current).toBe(second.result.current)
  })
})

describe('Link', () => {
  it('is a plain link that moves in-app on a plain click', () => {
    render(<Link href="/library/" className="x">Library</Link>)
    const link = screen.getByRole('link', { name: 'Library' })
    expect(link).toHaveAttribute('href', '/library/')
    fireEvent.click(link)
    expect(window.location.pathname).toBe('/library/')
  })

  it('leaves modified clicks and new-tab targets to the browser', () => {
    const leftToBrowser: boolean[] = []
    const record = (event: MouseEvent) => { leftToBrowser.push(!event.defaultPrevented); event.preventDefault() }
    document.addEventListener('click', record)
    render(<><Link href="/library/">A</Link><Link href="/unlock/" target="_blank">B</Link></>)
    fireEvent.click(screen.getByRole('link', { name: 'A' }), { ctrlKey: true })
    fireEvent.click(screen.getByRole('link', { name: 'B' }))
    document.removeEventListener('click', record)
    expect(leftToBrowser).toEqual([true, true])
    expect(window.location.pathname).toBe('/')
  })

  it('runs the caller’s onClick, which may cancel the move', () => {
    const onClick = vi.fn((event: React.MouseEvent) => event.preventDefault())
    render(<Link href="/library/" onClick={onClick}>A</Link>)
    fireEvent.click(screen.getByRole('link', { name: 'A' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe('/')
  })
})

describe('the app’s pages (app/root.tsx)', () => {
  it.each([
    ['/', 'home'], ['/library/', 'library'], ['/library', 'library'], ['/setup-pin/', 'setup-pin'], ['/unlock/', 'unlock'],
    ['/signin/', 'signin'], ['/auth/callback/', 'callback'], ['/s/AbC_123', 'share'], ['/s/AbC_123/', 'share'],
    ['/s/', 'not-found'], ['/s/a/b', 'not-found'], ['/settings/', 'not-found'],
  ])('%s is %s', (path, page) => {
    expect(pageFor(path)).toBe(page)
  })
})
