// Chutes Chat service worker.
//
// It caches one thing: an offline shell (/offline, its fonts and icons),
// shown when a page load fails for lack of a network. Nothing else:
//   - never API responses (/api/), other origins (presigned storage URLs),
//     POSTs, or anything else: chat content, files and keys never land in a
//     cache (blob: and data: URLs don't reach a service worker at all);
//   - never JavaScript: a cached chunk would outlive the HTTP cache
//     and be served without any integrity check, so a poisoned entry would
//     persist; hashed build assets are left to the browser's HTTP cache.
// Every cache name carries the build id (the `v` query the page registers
// this script with), and activating a new build deletes every other cache.
// The page also clears them on sign-out (lib/sw-caches.ts).
//
// Updates: a new worker waits until the page asks it to take over (the
// app shows "A new version is available"), then claims the open tabs. An
// open tab checks only this file for changes: a release that the tabs opened
// before it can't work with raises this number, and they offer the reload: 1

const BUILD = (() => {
  const v = new URL(self.location.href).searchParams.get('v') || ''
  return /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : 'unversioned'
})()
const SHELL_CACHE = `chutes-chat-shell-${BUILD}`
// The build's offline.html, at the address the asset server answers it on
// (/offline.html itself redirects there, and a redirected response can't
// answer a navigation).
const OFFLINE_URL = '/offline'
const OFFLINE_FONTS = ['/fonts/ibm-plex-sans-latin-wght-normal.woff2', '/fonts/ibm-plex-mono-latin-400-normal.woff2']
const SHELL_ASSETS = [OFFLINE_URL, ...OFFLINE_FONTS, '/icons/icon-192.png', '/icons/favicon-32.png']

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)))
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter((name) => name !== SHELL_CACHE).map((name) => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
})

async function navigation(request) {
  try {
    return await fetch(request)
  } catch (err) {
    const cache = await caches.open(SHELL_CACHE)
    const offline = await cache.match(OFFLINE_URL)
    if (!offline) throw err
    // A navigation refuses a response marked redirected: hand over a copy.
    if (!offline.redirected) return offline
    return new Response(offline.body, { status: offline.status, statusText: offline.statusText, headers: offline.headers })
  }
}

async function offlineFont(request, pathname) {
  try {
    return await fetch(request)
  } catch (err) {
    const cache = await caches.open(SHELL_CACHE)
    const font = await cache.match(pathname)
    if (!font) throw err
    return font
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return
  if (request.mode === 'navigate') {
    event.respondWith(navigation(request))
  } else if (OFFLINE_FONTS.includes(url.pathname)) {
    event.respondWith(offlineFont(request, url.pathname))
  }
})
