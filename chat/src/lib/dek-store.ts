/**
 * The unlocked DEK, kept across reloads.
 *
 * The browser stores the unwrapped DEK itself as a non-extractable AES-GCM
 * CryptoKey in IndexedDB: page script can use it while it runs, but its
 * bytes can't be read, copied off the device or turned back into the PIN
 * key. The raw PIN-derived session key is never stored: any script on the
 * origin could read it out and keep it, and it unwraps the DEK from the
 * server bundle for as long as the PIN stays the same.
 *
 * - One record per app user id (database `chutes-chat-keys`, store `dek`),
 *   with the fingerprint of the server bundle it came from: bootstrap
 *   checks it against GET /encryption/dek, so a PIN reset or a re-wrapped
 *   bundle elsewhere drops the stale key and asks for the PIN again.
 * - Every sign-out path clears the whole store (lib/session-cleanup.ts).
 * - Multiple tabs: IndexedDB is shared by the origin's tabs. A tab that
 *   unlocks writes the record and broadcasts it (components/
 *   encryption-provider.tsx), so a tab sitting on /unlock re-runs its
 *   bootstrap and unlocks too; a sign-out in one tab signs out every tab
 *   (the `storage` listener in lib/session-cleanup.ts) and clears the store.
 * - Without IndexedDB (some private modes) nothing is stored: the session
 *   stays unlocked in this tab's memory only and a reload asks for the PIN.
 */

const DB_NAME = 'chutes-chat-keys'
const STORE = 'dek'
const VERSION = 1
const RECORD_VERSION = 1

export interface StoredDek {
  v: typeof RECORD_VERSION
  userId: string
  chutesUserId: string
  /** Non-extractable AES-GCM key. */
  dek: CryptoKey
  /** SHA-256 hex of the wrapped DEK bundle it was unwrapped from. */
  fingerprint: string
  savedAt: number
}

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null)
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, VERSION)
    } catch {
      return resolve(null)
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE)
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  return dbPromise
}

function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<{ ok: boolean; value?: T }> {
  return openDb().then((db) => new Promise((resolve) => {
    if (!db) return resolve({ ok: false })
    let request: IDBRequest<T> | void
    try {
      const tx = db.transaction(STORE, mode)
      request = fn(tx.objectStore(STORE))
      tx.oncomplete = () => resolve({ ok: true, value: request ? request.result : undefined })
      tx.onerror = () => resolve({ ok: false })
      tx.onabort = () => resolve({ ok: false })
    } catch {
      resolve({ ok: false })
    }
  }))
}

function isUsableDek(value: unknown): value is CryptoKey {
  const key = value as CryptoKey | null | undefined
  return Boolean(key) && typeof key === 'object'
    && Array.isArray(key!.usages)
    && key!.type === 'secret'
    && key!.extractable === false
    && (key!.algorithm as { name?: string } | undefined)?.name === 'AES-GCM'
    && key!.usages.includes('encrypt')
    && key!.usages.includes('decrypt')
}

/** SHA-256 hex of a wrapped DEK (base64), matching the server's `fingerprint`. */
export async function wrappedDekFingerprint(wrappedDekBase64: string): Promise<string> {
  const binary = atob(wrappedDekBase64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Keep the unlocked DEK for this user. Resolves false when nothing could be stored. */
export async function saveStoredDek(record: Omit<StoredDek, 'v' | 'savedAt'>): Promise<boolean> {
  if (!isUsableDek(record.dek)) throw new Error('Only a non-extractable AES-GCM key may be stored')
  const value: StoredDek = { ...record, v: RECORD_VERSION, savedAt: Date.now() }
  const result = await run('readwrite', (store) => store.put(value, record.userId))
  return result.ok
}

/** The stored DEK of `userId`, or null (none, malformed, or IndexedDB unavailable). */
export async function loadStoredDek(userId: string): Promise<StoredDek | null> {
  const result = await run<StoredDek | undefined>('readonly', (store) => store.get(userId) as IDBRequest<StoredDek | undefined>)
  const record = result.value
  if (!record || record.v !== RECORD_VERSION || record.userId !== userId) return null
  if (typeof record.chutesUserId !== 'string' || typeof record.fingerprint !== 'string') return null
  if (!isUsableDek(record.dek)) return null
  return record
}

/** Forget one user's DEK (it no longer matches the server). */
export async function deleteStoredDek(userId: string): Promise<void> {
  await run('readwrite', (store) => store.delete(userId))
}

/** Forget every stored DEK (sign-out). */
export async function clearStoredDeks(): Promise<void> {
  await run('readwrite', (store) => store.clear())
}

/** Test hook: forget the open connection. */
export function _resetDekStoreForTests(): void {
  dbPromise = null
}
