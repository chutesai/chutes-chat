import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { auth } from '@/lib/auth'

/**
 * Local-only form drafts (no remote persistence: drafts hold plaintext
 * message content, so they never leave this browser). `clearAllDrafts` runs
 * on every sign-out (lib/session-cleanup.ts), and each draft is keyed by
 * the signed-in user's id, so even a draft a cleanup missed is never shown
 * to another account in this browser.
 */
const DRAFT_PREFIX = 'chutes_chat_draft_'

/** `chutes_chat_draft_<user id>:<key>` (no user: `anon`, never restored for an account). */
export function draftStorageKey(key: string, userId: string | null | undefined = auth.getUser()?.id): string {
  return `${DRAFT_PREFIX}${userId || 'anon'}:${key}`
}

/**
 * Default maximum draft age before it is considered stale (7 days)
 */
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Draft metadata stored alongside the draft content
 */
interface DraftMetadata {
  savedAt: number
  version: number
}

/**
 * Stored draft structure
 */
interface StoredDraft<T> {
  data: T
  meta: DraftMetadata
}

/**
 * Options for useDraftState hook
 */
interface UseDraftStateOptions<T> {
  /**
   * Unique key to identify this draft (e.g., 'composer:{chatId}', 'edit:{chatId}:{messageId}')
   */
  key: string
  
  /**
   * Initial value if no draft exists
   */
  initialValue: T
  
  /**
   * Debounce delay in milliseconds (default: 150)
   */
  debounceMs?: number
  
  /**
   * Maximum age of draft in milliseconds before it's considered stale (default: 7 days)
   */
  maxAgeMs?: number
  
  /**
   * Whether to enable draft saving (default: true).
   */
  enabled?: boolean
  
  /**
   * Function to determine if two values are equal (for dirty checking).
   * If not provided, uses JSON.stringify comparison.
   */
  isEqual?: (a: T, b: T) => boolean
  
  /**
   * Optional callback when draft is restored
   */
  onRestore?: (draft: T) => void

  /**
   * Whether to auto-restore drafts on enable/key change (default: true).
   * Set to false to start fresh but still allow saving new drafts.
   */
  restoreOnOpen?: boolean

}

/**
 * Return type for useDraftState hook
 */
interface UseDraftStateReturn<T> {
  /**
   * Current value
   */
  value: T
  
  /**
   * Update the value (will auto-save to storage)
   */
  setValue: (value: T | ((prev: T) => T)) => void
  
  /**
   * Whether a draft was restored on mount
   */
  wasRestored: boolean
  
  /**
   * Clear the draft from storage and reset to initial value
   */
  clearDraft: () => void
  
  /**
   * Manually discard the current draft (keep current value but clear storage)
   */
  discardDraft: () => void
  
  /**
   * Whether the current value differs from the initial value
   */
  isDirty: boolean
  
  /**
   * Timestamp when the draft was last saved (if any)
   */
  lastSavedAt: number | null
  
  /**
   * Dismiss the "restored from draft" notification
   */
  dismissRestoreNotification: () => void
  
  /**
   * Whether to show the restore notification
   */
  showRestoreNotification: boolean

  /**
   * Whether a draft restore is in flight (key change / just enabled).
   */
  isLoading: boolean
}

/**
 * Default equality check using JSON
 */
function defaultIsEqual<T>(a: T, b: T): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * Load a draft from localStorage; an expired one is removed
 */
function loadDraftFromLocalStorage<T>(storageKey: string, maxAgeMs: number): StoredDraft<T> | null {
  if (typeof window === 'undefined') return null
  
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const parsed: StoredDraft<T> = JSON.parse(stored)
      
      // Check if draft is expired
      if (parsed.meta && Date.now() - parsed.meta.savedAt < maxAgeMs) {
        return parsed
      } else {
        // Draft expired, clean it up
        localStorage.removeItem(storageKey)
      }
    }
  } catch {
    // Failed to parse, ignore
  }
  return null
}

/**
 * Save a draft to localStorage; returns the save time
 */
function saveDraftToLocalStorage<T>(storageKey: string, data: T): number {
  const savedAt = Date.now()
  const stored: StoredDraft<T> = {
    data,
    meta: {
      savedAt,
      version: 1
    }
  }
  localStorage.setItem(storageKey, JSON.stringify(stored))
  return savedAt
}

/**
 * Remove expired `chutes_chat_draft_*` entries, so write-once keys (message
 * edits, inputs of abandoned chats) don't pile up until the quota runs out.
 * The sweep uses the module default age because it runs across keys owned by
 * many hook instances; each key's own max age is applied on read.
 */
function sweepExpiredDrafts(): void {
  if (typeof window === 'undefined') return
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i)
      if (!storageKey?.startsWith(DRAFT_PREFIX)) continue
      try {
        const stored = localStorage.getItem(storageKey)
        if (!stored) continue
        const parsed: StoredDraft<unknown> = JSON.parse(stored)
        // Mirrors the read path: entries without meta or past max age are stale
        if (!parsed.meta || Date.now() - parsed.meta.savedAt >= DEFAULT_MAX_AGE_MS) {
          keysToRemove.push(storageKey)
        }
      } catch {
        // Tolerant parsing like the read path: leave unparseable entries alone
      }
    }
    keysToRemove.forEach(k => localStorage.removeItem(k))
  } catch {
    // localStorage unavailable (privacy mode) - nothing to sweep
  }
}

/**
 * localStorage write that recovers from quota exhaustion by sweeping
 * expired drafts and retrying once. Returns null when the retry also fails.
 */
function writeDraftWithQuotaRecovery<T>(storageKey: string, data: T): number | null {
  try {
    return saveDraftToLocalStorage(storageKey, data)
  } catch {
    sweepExpiredDrafts()
    try {
      return saveDraftToLocalStorage(storageKey, data)
    } catch (e) {
      console.warn('Failed to save draft to localStorage:', e)
      return null
    }
  }
}

// Reclaim expired drafts once at module init (SSR-guarded)
if (typeof window !== 'undefined') {
  sweepExpiredDrafts()
}

/**
 * Hook for managing form state with automatic draft saving.
 * 
 * Features:
 * - localStorage only (plaintext never reaches the server)
 * - Debounced auto-save
 * - Draft restoration when key changes or enabled becomes true
 * - Dirty checking to avoid unnecessary saves
 * - Draft expiration (default 7 days)
 * - Clear/discard draft functionality
 * 
 * @example
 * ```tsx
 * const { value, setValue, clearDraft } = useDraftState({
 *   key: `composer:${chatId}`,
 *   initialValue: ''
 * })
 * ```
 */
export function useDraftState<T>({
  key,
  initialValue,
  debounceMs = 150,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  enabled = true,
  isEqual = defaultIsEqual,
  onRestore,
  restoreOnOpen = true,
}: UseDraftStateOptions<T>): UseDraftStateReturn<T> {
  const storageKey = draftStorageKey(key)
  
  // Track refs for comparison
  const previousKeyRef = useRef<string | null>(null)
  const previousEnabledRef = useRef<boolean>(false)
  const initialValueRef = useRef<T>(initialValue)
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)
  const pendingSaveRef = useRef<T | null>(null)
  const isSavingRef = useRef(false)
  // Bumped by clearDraft/discardDraft so a save chain that was already
  // in flight (or queued behind one) when the draft was cleared cannot
  // resurrect it afterwards.
  const saveGenerationRef = useRef(0)
  // The debounced-but-not-yet-written value, flushed on unmount
  // instead of dropped with the timer.
  const debouncedValueRef = useRef<T | null>(null)
  // Gate state updates from save chains that settle after unmount.
  const isMountedRef = useRef(true)
  
  // State
  const [value, setValueInternal] = useState<T>(initialValue)
  const [wasRestored, setWasRestored] = useState(false)
  const [showRestoreNotification, setShowRestoreNotification] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const valueRef = useRef<T>(initialValue)
  const loadCounterRef = useRef(0)
  
  // Update initialValueRef when initialValue changes
  useEffect(() => {
    initialValueRef.current = initialValue
  }, [initialValue])

  // Track latest value to avoid overwriting user edits after async draft load
  useEffect(() => {
    valueRef.current = value
  }, [value])
  
  // Load / save / delete the draft in localStorage. Async so restores keep
  // the same race handling as an asynchronous store would need.
  const loadDraft = useCallback(async (): Promise<StoredDraft<T> | null> => {
    return loadDraftFromLocalStorage<T>(storageKey, maxAgeMs)
  }, [storageKey, maxAgeMs])

  // Null when the write failed (quota), so no save time is reported
  // for lost data.
  const saveDraftToStorage = useCallback(async (data: T): Promise<number | null> => {
    return writeDraftWithQuotaRecovery(storageKey, data)
  }, [storageKey])

  const deleteDraftFromStorage = useCallback(async () => {
    if (typeof window !== 'undefined') {
      try { localStorage.removeItem(storageKey) } catch { /* unavailable */ }
    }
  }, [storageKey])

  // Key and enabled changes. Reads initialValueRef.current, not initialValue:
  // a caller that passes a new object each render would otherwise loop.
  useEffect(() => {
    const keyChanged = previousKeyRef.current !== null && previousKeyRef.current !== key
    const justEnabled = !previousEnabledRef.current && enabled
    
    previousKeyRef.current = key
    previousEnabledRef.current = enabled
    
    // If not enabled, reset state to initial value and don't do anything
    if (!enabled) {
      // Cancel the pending debounce timer - the scheduled processSave
      // closure bypasses saveToStorage's enabled guard, so a keystroke made
      // <= debounceMs before disabling would still write afterwards.
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      debouncedValueRef.current = null
      setValueInternal(initialValueRef.current)
      setWasRestored(false)
      setShowRestoreNotification(false)
      setLastSavedAt(null)
      return
    }
    
    // If key changed or just became enabled, try to restore from storage
    if (keyChanged || justEnabled) {
      if (!restoreOnOpen) {
        setIsLoading(false)
        setValueInternal(initialValueRef.current)
        setWasRestored(false)
        setShowRestoreNotification(false)
        setLastSavedAt(null)
        return
      }
      // Cancel any pending save (and its unmount-flush copy - both belong to
      // the previous key)
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      debouncedValueRef.current = null
      
      // Reset synchronously so the previous key's value is never left
      // rendered (and editable) under the new key while the async load
      // resolves. This must happen BEFORE loadStartValue is snapshotted
      // below - otherwise the typed-during-load guard would compare against
      // the previous key's value and preserve a cross-key hybrid.
      setValueInternal(initialValueRef.current)
      valueRef.current = initialValueRef.current
      setWasRestored(false)
      setShowRestoreNotification(false)
      setLastSavedAt(null)
      
      setIsLoading(true)
      const loadId = ++loadCounterRef.current
      const loadStartValue = valueRef.current
      
      loadDraft().then(draft => {
        if (loadCounterRef.current !== loadId) return
        setIsLoading(false)
        
        // If user edited while loading, do not overwrite their changes
        if (!isEqual(valueRef.current, loadStartValue)) {
          return
        }
        
        if (draft && !isEqual(draft.data, initialValueRef.current)) {
          // Found a valid draft that's different from initial value
          setValueInternal(draft.data)
          setWasRestored(true)
          setShowRestoreNotification(true)
          setLastSavedAt(draft.meta.savedAt)
          onRestore?.(draft.data)
        } else {
          // No draft or draft matches initial value
          setValueInternal(initialValueRef.current)
          setWasRestored(false)
          setShowRestoreNotification(false)
          setLastSavedAt(null)
        }
      }).catch(() => {
        if (loadCounterRef.current !== loadId) return
        setIsLoading(false)
        
        // If user edited while loading, keep current value
        if (!isEqual(valueRef.current, loadStartValue)) {
          return
        }
        
        setValueInternal(initialValueRef.current)
      })
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, isEqual, onRestore, loadDraft, restoreOnOpen])
  
  // Process pending save
  const processSave = useCallback(async (data: T) => {
    if (isSavingRef.current) {
      // Already saving, queue this data
      pendingSaveRef.current = data
      return
    }
    
    isSavingRef.current = true
    // Capture the generation so a clearDraft/discardDraft that runs
    // while this save is in flight invalidates its result.
    const generation = saveGenerationRef.current
    
    try {
      // Only save if different from initial value
      if (!isEqual(data, initialValueRef.current)) {
        const savedAt = await saveDraftToStorage(data)
        // The draft was cleared while this save was in flight - the
        // stale result must not resurface as a successful save.
        if (saveGenerationRef.current !== generation) return
        // Null means no storage layer persisted the data; showing a
        // timestamp would report a save for lost data.
        // Skip state updates once unmounted.
        if (savedAt !== null && isMountedRef.current) {
          setLastSavedAt(savedAt)
        }
      } else {
        // If back to initial value, remove draft
        await deleteDraftFromStorage()
        if (saveGenerationRef.current !== generation) return
        if (isMountedRef.current) {
          setLastSavedAt(null)
        }
      }
    } catch (e) {
      console.warn('Failed to save draft:', e)
    } finally {
      isSavingRef.current = false
      
      // Process any pending save. A value queued after clearDraft belongs to
      // the new generation (clearDraft nulls the stale queue entry itself),
      // so no generation check here - dropping it would lose post-clear
      // typing.
      if (pendingSaveRef.current !== null) {
        const pending = pendingSaveRef.current
        pendingSaveRef.current = null
        processSave(pending)
      }
    }
  }, [isEqual, saveDraftToStorage, deleteDraftFromStorage])
  
  // Debounced save to storage
  const saveToStorage = useCallback((data: T) => {
    if (!enabled || typeof window === 'undefined') return
    
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }
    
    // Remember what the timer will write so unmount can flush it.
    debouncedValueRef.current = data
    debounceTimerRef.current = setTimeout(() => {
      debouncedValueRef.current = null
      processSave(data)
    }, debounceMs)
  }, [enabled, debounceMs, processSave])
  
  // Exposed setValue that also triggers save
  const setValue = useCallback((newValue: T | ((prev: T) => T)) => {
    setValueInternal(prev => {
      const resolved = typeof newValue === 'function' 
        ? (newValue as (prev: T) => T)(prev) 
        : newValue
      saveToStorage(resolved)
      return resolved
    })
  }, [saveToStorage])
  
  // Clear draft and reset to initial value
  const clearDraft = useCallback(() => {
    // Cancel every path a stale save could ride back on - the debounce
    // timer, its unmount-flush copy, the value queued behind an in-flight
    // save, and (via the generation bump) the in-flight save's completion.
    saveGenerationRef.current++
    pendingSaveRef.current = null
    debouncedValueRef.current = null
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    deleteDraftFromStorage()
    setValueInternal(initialValueRef.current)
    setWasRestored(false)
    setShowRestoreNotification(false)
    setLastSavedAt(null)
  }, [deleteDraftFromStorage])
  
  // Discard draft from storage but keep current value
  const discardDraft = useCallback(() => {
    // Same cancellation as clearDraft - see above.
    saveGenerationRef.current++
    pendingSaveRef.current = null
    debouncedValueRef.current = null
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    deleteDraftFromStorage()
    setWasRestored(false)
    setShowRestoreNotification(false)
    setLastSavedAt(null)
  }, [deleteDraftFromStorage])
  
  // Dismiss the restore notification
  const dismissRestoreNotification = useCallback(() => {
    setShowRestoreNotification(false)
  }, [])
  
  const isDirty = useMemo(() => {
    // Compare against the prop directly - initialValueRef is synced in
    // a post-render effect, so reading it here is one render stale when
    // initialValue changes. The object-identity loop the key-change effect
    // guards against applies to effect dependencies (re-running side
    // effects), not to recomputing this memo.
    return !isEqual(value, initialValue)
  }, [value, isEqual, initialValue])
  
  // Flush (not drop) the debounced value on unmount - clearing the
  // timer alone loses the last <= debounceMs of typing (e.g. a virtualized
  // editing row scrolled out of the list). The ref indirection lets the
  // one-time unmount cleanup read the current key/callbacks instead of
  // first-render closures.
  const flushPendingOnUnmountRef = useRef<() => void>(() => {})
  useEffect(() => {
    flushPendingOnUnmountRef.current = () => {
      const pending = debouncedValueRef.current
      debouncedValueRef.current = null
      if (pending === null) return
      if (isEqual(pending, initialValueRef.current)) {
        // Mirror processSave: a value back at initial means "no draft".
        void deleteDraftFromStorage()
      } else {
        writeDraftWithQuotaRecovery(storageKey, pending)
      }
    }
  })
  
  // Cleanup on unmount: cancel the timer, then flush its pending value
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      flushPendingOnUnmountRef.current()
    }
  }, [])
  
  return {
    value,
    setValue,
    wasRestored,
    clearDraft,
    discardDraft,
    isDirty,
    lastSavedAt,
    dismissRestoreNotification,
    showRestoreNotification,
    isLoading
  }
}

/**
 * Get a draft from localStorage without using the hook
 * Useful for checking if a draft exists before showing a form
 */
export function getDraft<T>(key: string): T | null {
  if (typeof window === 'undefined') return null
  
  try {
    const stored = localStorage.getItem(draftStorageKey(key))
    if (stored) {
      const parsed: StoredDraft<T> = JSON.parse(stored)
      // Check if not expired (7 days)
      if (parsed.meta && Date.now() - parsed.meta.savedAt < 7 * 24 * 60 * 60 * 1000) {
        return parsed.data
      }
    }
  } catch {
    // Ignore
  }
  return null
}

/** Clear a specific draft. */
export function clearDraftByKey(key: string): void {
  if (typeof window === 'undefined') return
  try { localStorage.removeItem(draftStorageKey(key)) } catch { /* unavailable */ }
}

/** Clear every draft (sign-out: drafts hold plaintext). */
export function clearAllDrafts(): void {
  if (typeof window === 'undefined') return
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(DRAFT_PREFIX)) keysToRemove.push(key)
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key))
  } catch {
    // localStorage unavailable
  }
}

export default useDraftState
