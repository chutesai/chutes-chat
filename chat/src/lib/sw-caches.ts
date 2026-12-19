/**
 * The service worker's Cache Storage (public/sw.js names every cache
 * `chutes-chat-<kind>-<build id>`). Nothing secret is ever cached there, but
 * a sign-out still leaves nothing behind.
 */

export const APP_CACHE_PREFIX = 'chutes-chat-'

/** Delete every cache this app created. Never throws. */
export async function clearAppCaches(): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const names = await caches.keys()
    await Promise.all(names.filter((name) => name.startsWith(APP_CACHE_PREFIX)).map((name) => caches.delete(name)))
  } catch {
    // Cache Storage unavailable (some private modes): nothing to clear.
  }
}
