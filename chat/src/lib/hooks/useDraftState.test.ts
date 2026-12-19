import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { auth } from '@/lib/auth'
import { clearAllDrafts, clearDraftByKey, draftStorageKey, useDraftState } from '@/lib/hooks/useDraftState'

/**
 * Regression tests for draft state: cancelled saves, key changes, quota
 * handling, disabling, unmount flushes and isDirty (drafts here are
 * local-only: they hold plaintext message content).
 */

// No one signed in during these tests: drafts are under the `anon` owner.
const DRAFT_PREFIX = 'chutes_chat_draft_anon:'
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** Drain microtasks (and zero-delay timers) so pending loads/saves settle. */
async function flushAsync() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

/** Fire the 150ms debounce and drain whatever the save chain schedules. */
async function fireDebounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150)
  })
}

function seedLocalDraft(key: string, data: unknown, savedAt = Date.now()) {
  localStorage.setItem(
    `${DRAFT_PREFIX}${key}`,
    JSON.stringify({ data, meta: { savedAt, version: 1 } })
  )
}

function readLocalDraft(key: string): unknown | null {
  const raw = localStorage.getItem(`${DRAFT_PREFIX}${key}`)
  return raw ? JSON.parse(raw).data : null
}

interface HookProps {
  key: string
  initialValue?: string
  enabled?: boolean
}

function renderDraftHook(initialProps: HookProps) {
  return renderHook(
    (props: HookProps) =>
      useDraftState<string>({
        key: props.key,
        initialValue: props.initialValue ?? '',
        enabled: props.enabled ?? true,
      }),
    { initialProps }
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('clearDraft cancels the pending save', () => {
  it('does not resurrect a cleared draft from a pending debounce', async () => {
    const { result } = renderDraftHook({ key: 'dr1' })
    await flushAsync()

    act(() => result.current.setValue('hello'))
    await fireDebounce()
    expect(readLocalDraft('dr1')).toBe('hello')

    act(() => result.current.setValue('hello world'))
    act(() => result.current.clearDraft())
    await fireDebounce()

    expect(readLocalDraft('dr1')).toBeNull()
    expect(result.current.value).toBe('')
    expect(result.current.lastSavedAt).toBeNull()
  })

  it('still saves values typed after clearDraft', async () => {
    const { result } = renderDraftHook({ key: 'dr1b' })
    await flushAsync()

    act(() => result.current.setValue('old'))
    await fireDebounce()
    act(() => result.current.clearDraft())
    act(() => result.current.setValue('new after clear'))
    await fireDebounce()

    expect(readLocalDraft('dr1b')).toBe('new after clear')
  })
})

describe('key change resets synchronously and exposes isLoading', () => {
  it('resets value to initialValue synchronously on key change, before the load resolves', async () => {
    seedLocalDraft('b', 'draft-b')

    const { result, rerender } = renderDraftHook({ key: 'a', initialValue: 'init' })
    await flushAsync()
    act(() => result.current.setValue('typed under a'))
    expect(result.current.value).toBe('typed under a')

    // Immediately after the key-change commit, before the async load resolves,
    // the previous key's text must be gone and the load must be visible.
    rerender({ key: 'b', initialValue: 'init' })
    expect(result.current.value).toBe('init')
    expect(result.current.isLoading).toBe(true)
    expect(result.current.wasRestored).toBe(false)
    expect(result.current.lastSavedAt).toBeNull()

    await flushAsync()
    expect(result.current.value).toBe('draft-b')
    expect(result.current.wasRestored).toBe(true)
    expect(result.current.isLoading).toBe(false)
  })

  it('preserves typing that happens during the load without mixing in the previous key value', async () => {
    seedLocalDraft('d', 'draft-d')

    const { result, rerender } = renderDraftHook({ key: 'c', initialValue: 'init' })
    await flushAsync()
    act(() => result.current.setValue('typed under c'))

    rerender({ key: 'd', initialValue: 'init' })
    // Typing during the load window wins over the restored draft...
    act(() => result.current.setValue('typed under d'))
    await flushAsync()
    // ...and the guard compared against the post-reset initial value, not
    // the previous key's text, so no cross-key hybrid survives.
    expect(result.current.value).toBe('typed under d')
  })
})

describe('quota failures and expired-draft sweep', () => {
  it('reports no save timestamp when the only storage layer (localStorage) fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError')
    })

    const { result } = renderDraftHook({ key: 'dr3' })
    await flushAsync()

    act(() => result.current.setValue('lost to quota'))
    await fireDebounce()

    expect(result.current.lastSavedAt).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to save draft to localStorage:',
      expect.anything()
    )
    setItemSpy.mockRestore()
  })

  it('sweeps expired drafts on quota error and retries the write once', async () => {
    seedLocalDraft('expired', 'stale', Date.now() - WEEK_MS - 1000)
    seedLocalDraft('fresh', 'keep me')

    const originalSetItem = Storage.prototype.setItem
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementationOnce(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      })
      .mockImplementation(function (this: Storage, ...args) {
        return originalSetItem.apply(this, args)
      })

    const { result } = renderDraftHook({ key: 'dr3-sweep' })
    await flushAsync()

    act(() => result.current.setValue('written on retry'))
    await fireDebounce()

    expect(localStorage.getItem(`${DRAFT_PREFIX}expired`)).toBeNull()
    expect(readLocalDraft('fresh')).toBe('keep me')
    expect(readLocalDraft('dr3-sweep')).toBe('written on retry')
    expect(result.current.lastSavedAt).not.toBeNull()
    setItemSpy.mockRestore()
  })

  it('sweeps expired drafts once at module init, tolerating malformed entries', async () => {
    seedLocalDraft('init-expired', 'stale', Date.now() - WEEK_MS - 1000)
    seedLocalDraft('init-fresh', 'keep me')
    localStorage.setItem(`${DRAFT_PREFIX}malformed`, 'not-json{')
    localStorage.setItem('unrelated_key', 'untouched')

    // Re-import a fresh module instance so its init-time sweep runs against
    // the seeded storage (the top-level import already ran on empty storage).
    vi.resetModules()
    await import('@/lib/hooks/useDraftState')

    expect(localStorage.getItem(`${DRAFT_PREFIX}init-expired`)).toBeNull()
    expect(readLocalDraft('init-fresh')).toBe('keep me')
    expect(localStorage.getItem(`${DRAFT_PREFIX}malformed`)).toBe('not-json{')
    expect(localStorage.getItem('unrelated_key')).toBe('untouched')
  })
})

describe('disabling clears the pending debounce timer', () => {
  it('does not write a keystroke made just before enabled flips to false', async () => {
    const { result, rerender } = renderDraftHook({ key: 'dr4', enabled: true })
    await flushAsync()

    // Keystroke <=150ms before disable: timer is pending when the disable
    // branch runs.
    act(() => result.current.setValue('should never persist'))
    rerender({ key: 'dr4', enabled: false })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(localStorage.getItem(`${DRAFT_PREFIX}dr4`)).toBeNull()
  })
})

describe('unmount flushes the pending debounced value', () => {
  it('synchronously writes the last <=150ms of typing to localStorage on unmount', async () => {
    const { result, unmount } = renderDraftHook({ key: 'dr5' })
    await flushAsync()

    act(() => result.current.setValue('almost lost'))
    // Unmount before the debounce fires (e.g. virtualized row scrolled out).
    unmount()

    expect(readLocalDraft('dr5')).toBe('almost lost')
  })

  it('does not flush a value that was cleared before unmount', async () => {
    const { result, unmount } = renderDraftHook({ key: 'dr5-cleared' })
    await flushAsync()

    act(() => result.current.setValue('cleared before unmount'))
    act(() => result.current.clearDraft())
    unmount()
    await flushAsync()

    expect(localStorage.getItem(`${DRAFT_PREFIX}dr5-cleared`)).toBeNull()
  })
})

describe('reactive isDirty', () => {
  it('recomputes isDirty when initialValue changes', async () => {
    const { result, rerender } = renderDraftHook({ key: 'dirty', initialValue: 'a' })
    await flushAsync()
    expect(result.current.isDirty).toBe(false)

    // Same key, new initialValue: the current value ('a') now differs from
    // the initial value ('b'), so the memo must recompute.
    rerender({ key: 'dirty', initialValue: 'b' })
    expect(result.current.isDirty).toBe(true)
  })
})

describe('clearing drafts', () => {
  it('clears one draft or every draft (sign-out), leaving other keys alone', () => {
    seedLocalDraft('one', 'a')
    seedLocalDraft('two', 'b')
    localStorage.setItem('unrelated_key', 'untouched')

    clearDraftByKey('one')
    expect(readLocalDraft('one')).toBeNull()
    expect(readLocalDraft('two')).toBe('b')

    clearAllDrafts()
    expect(readLocalDraft('two')).toBeNull()
    expect(localStorage.getItem('unrelated_key')).toBe('untouched')
  })
})

describe('drafts are keyed by user', () => {
  const signIn = (id: string) => auth.updateUser({ id } as never)

  afterEach(() => {
    localStorage.clear()
  })

  it('stores a draft under the signed-in user and never shows it to another account', async () => {
    signIn('user-a')
    expect(draftStorageKey('composer:c1')).toBe('chutes_chat_draft_user-a:composer:c1')
    localStorage.setItem(draftStorageKey('composer:c1'), JSON.stringify({ data: 'secret draft', meta: { savedAt: Date.now(), version: 1 } }))
    const a = renderHook(() => useDraftState({ key: 'composer:c1', initialValue: '' }))
    await flushAsync()
    expect(a.result.current.value).toBe('secret draft')
    a.unmount()

    // Another account in the same browser (a cleanup that never ran): nothing.
    signIn('user-b')
    const b = renderHook(() => useDraftState({ key: 'composer:c1', initialValue: '' }))
    await flushAsync()
    expect(b.result.current.value).toBe('')
    b.unmount()
  })

  it('the sign-out cleanup removes every user\'s drafts', () => {
    localStorage.setItem('chutes_chat_draft_user-a:x', '{}')
    localStorage.setItem('chutes_chat_draft_user-b:y', '{}')
    clearAllDrafts()
    expect(localStorage.getItem('chutes_chat_draft_user-a:x')).toBeNull()
    expect(localStorage.getItem('chutes_chat_draft_user-b:y')).toBeNull()
  })
})
