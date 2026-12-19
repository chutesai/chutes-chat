/**
 * A tiny IndexedDB key-value store (database `chutes-chat`, object store
 * `kv`). Every call resolves to null/undefined instead of throwing when
 * IndexedDB is unavailable (private modes, old browsers, tests).
 */

const DB_NAME = 'chutes-chat'

/** Key prefix of the encrypted search index (lib/search/search-index.ts); here so sign-out can clear it without loading the index. */
export const SEARCH_INDEX_KEY_PREFIX = 'chutes-chat:index:'
const STORE = 'kv'
const VERSION = 1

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
      // Another tab upgrading the schema: let it, and reopen next time.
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

function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return openDb().then((db) => new Promise<T | undefined>((resolve) => {
    if (!db) return resolve(undefined)
    let request: IDBRequest<T> | void
    try {
      const tx = db.transaction(STORE, mode)
      request = fn(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(request ? request.result : undefined)
      tx.onerror = () => resolve(undefined)
      tx.onabort = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  }))
}

export function idbGet<T = unknown>(key: string): Promise<T | undefined> {
  return run<T>('readonly', (store) => store.get(key) as IDBRequest<T>)
}

export async function idbSet(key: string, value: unknown): Promise<void> {
  await run('readwrite', (store) => store.put(value, key))
}

export async function idbDelete(key: string): Promise<void> {
  await run('readwrite', (store) => store.delete(key))
}

/** Delete every key starting with `prefix`. */
export async function idbDeletePrefix(prefix: string): Promise<void> {
  await run('readwrite', (store) => store.delete(IDBKeyRange.bound(prefix, `${prefix}￿`)))
}

/** Test hook: forget the open connection. */
export function _resetIdbForTests(): void {
  dbPromise = null
}
