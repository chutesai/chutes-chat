import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { _resetServiceWorkerPolicyForTests, PwaManager, serviceWorkerUrl, SW_TRUSTED_TYPES_POLICY } from './pwa-manager'
import { TRUSTED_TYPES_POLICIES } from '@/lib/csp'

afterEach(() => {
  cleanup()
  _resetServiceWorkerPolicyForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('PwaManager', () => {
  // The reloaded page registers its own build's worker, which then waits: that one is no news.
  it.each(['installing', 'waiting'] as const)('registers the worker and offers a reload for a later version, not for its own one (%s)', async (at) => {
    vi.stubEnv('PUBLIC_CHAT_ENABLE_SW', 'true')
    const worker = () => Object.assign(new EventTarget(), { state: 'installing', postMessage: vi.fn() })
    const installed = (one: ReturnType<typeof worker>) => act(() => { one.state = 'installed'; one.dispatchEvent(new Event('statechange')) })
    const own = worker()
    const registration = Object.assign(new EventTarget(), { installing: null as unknown, waiting: null as unknown, [at]: own, update: vi.fn(async () => {}) })
    const register = vi.fn(async () => registration)
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register, controller: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    })
    render(<PwaManager />)
    await act(async () => {})
    // The build id rides on the script URL (its caches are named after it).
    expect(register).toHaveBeenCalledWith('/sw.js?v=dev', { scope: '/', updateViaCache: 'none' })
    // The browser tells of the own one after `register` has answered.
    if (at === 'installing') registration.dispatchEvent(new Event('updatefound'))
    installed(own)
    expect(screen.queryByTestId('update-prompt')).toBeNull()
    const later = worker()
    Object.assign(registration, { installing: later, waiting: own })
    registration.dispatchEvent(new Event('updatefound'))
    expect(screen.queryByTestId('update-prompt')).toBeNull()
    installed(later)
    fireEvent.click(within(await screen.findByTestId('update-prompt'), 'Reload'))
    expect(later.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
    expect(own.postMessage).not.toHaveBeenCalled()
    // Another tab let it take over: the button reloads by itself.
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    later.state = 'activated'
    fireEvent.click(within(screen.getByTestId('update-prompt'), 'Reload'))
    expect(reload).toHaveBeenCalledOnce()
    expect(later.postMessage).toHaveBeenCalledOnce()
  })

  it('registers through a Trusted Types policy that only accepts the worker script', async () => {
    vi.stubEnv('PUBLIC_CHAT_ENABLE_SW', 'true')
    let rules: { createScriptURL: (input: string) => string } | undefined
    const createPolicy = vi.fn((_name: string, r: typeof rules) => {
      rules = r
      return { createScriptURL: (input: string) => ({ trusted: r!.createScriptURL(input) }) }
    })
    vi.stubGlobal('trustedTypes', { createPolicy })
    const registration = { waiting: null, installing: null, addEventListener: vi.fn(), update: vi.fn(async () => {}) }
    const register = vi.fn(async () => registration)
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register, controller: null, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    })
    render(<PwaManager />)
    await act(async () => {})
    expect(createPolicy).toHaveBeenCalledWith(SW_TRUSTED_TYPES_POLICY, expect.anything())
    expect(TRUSTED_TYPES_POLICIES).toContain(SW_TRUSTED_TYPES_POLICY)
    expect(register).toHaveBeenCalledWith({ trusted: '/sw.js?v=dev' }, { scope: '/', updateViaCache: 'none' })
    expect(() => rules!.createScriptURL('https://other.example/sw.js')).toThrow()
    expect(() => rules!.createScriptURL('/sw.js?v=x&y=<z>')).toThrow()
  })

  it('offers install on a phone and remembers a dismissal', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener() {}, removeEventListener() {} }))
    render(<PwaManager />)
    const event = Object.assign(new Event('beforeinstallprompt'), {
      prompt: vi.fn(async () => {}),
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    })
    act(() => { window.dispatchEvent(event) })
    expect(await screen.findByTestId('install-hint')).toHaveTextContent('Install Chutes Chat')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss install hint' }))
    expect(screen.queryByTestId('install-hint')).toBeNull()
    expect(localStorage.getItem('chutes_chat_install_hint_dismissed')).toBe('1')
  })
})

function within(el: HTMLElement, text: string): HTMLElement {
  return Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes(text)) as HTMLElement
}

/** Runs public/sw.js against a fake service-worker global. */
function loadServiceWorker(scriptUrl = 'https://app.test/sw.js?v=build-2') {
  const handlers: Record<string, (event: unknown) => void> = {}
  const stores = new Map<string, Map<string, Response>>()
  const caches = {
    open: vi.fn(async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)!
      return {
        match: async (req: Request | string) => store.get(typeof req === 'string' ? req : new URL(req.url).pathname)?.clone(),
        put: async (req: Request, res: Response) => { store.set(new URL(req.url).pathname, res) },
        addAll: async (urls: string[]) => { for (const u of urls) store.set(u, new Response(`cached ${u}`)) },
        keys: async () => [...store.keys()].map((k) => new Request(`https://app.test${k}`)),
        delete: async (req: Request) => store.delete(new URL(req.url).pathname),
      }
    }),
    keys: vi.fn(async () => [...stores.keys(), 'old-cache', 'chutes-chat-shell-build-1', 'chutes-chat-static-v1']),
    delete: vi.fn(async () => true),
  }
  const fetchMock = vi.fn(async (req: Request) => new Response(`network ${new URL(req.url).pathname}`, { status: 200 }))
  const self = {
    location: new URL(scriptUrl),
    clients: { claim: vi.fn(async () => {}) },
    skipWaiting: vi.fn(),
    addEventListener: (type: string, fn: (event: unknown) => void) => { handlers[type] = fn },
  }
  const code = readFileSync(path.join(process.cwd(), 'chat/public/sw.js'), 'utf8')
  new Function('self', 'caches', 'fetch', code)(self, caches, fetchMock)
  const fire = async (request: Request) => {
    let responded: Promise<Response> | undefined
    handlers.fetch({ request, respondWith: (p: Promise<Response>) => { responded = p } })
    return responded
  }
  return { handlers, stores, fetchMock, fire, self, caches }
}

describe('chat/public/sw.js', () => {
  it('differs from the script of tabs that accept evidence for 15 minutes only, so that they offer the reload', () => {
    const script = readFileSync(path.join(process.cwd(), 'chat/public/sw.js'))
    expect(createHash('sha256').update(script).digest('hex')).not.toBe('3b4ef51e379a14d9907eb98ae2d29bca36e2c10185ee017bc40e6bb87b80916b')
  })

  it('never handles API, cross-origin or non-GET requests', async () => {
    const sw = loadServiceWorker()
    expect(await sw.fire(new Request('https://app.test/api/chat/messages/chat/c1/encrypted'))).toBeUndefined()
    expect(await sw.fire(new Request('https://app.test/api/chat/files/f1/blob'))).toBeUndefined()
    expect(await sw.fire(new Request('https://bucket.s3.example/blob?sig=1'))).toBeUndefined()
    expect(await sw.fire(new Request('https://app.test/_astro/x.js', { method: 'POST' }))).toBeUndefined()
    expect(sw.caches.open).not.toHaveBeenCalled()
  })

  it('never caches JavaScript or other build assets (left to the HTTP cache)', async () => {
    const sw = loadServiceWorker()
    expect(await sw.fire(new Request('https://app.test/_astro/chunks/abc123.js'))).toBeUndefined()
    expect(await sw.fire(new Request('https://app.test/_astro/css/app.css'))).toBeUndefined()
    expect(await sw.fire(new Request('https://app.test/sw.js?v=build-2'))).toBeUndefined()
    expect(sw.caches.open).not.toHaveBeenCalled()
    expect(sw.fetchMock).not.toHaveBeenCalled()
  })

  it('serves the offline shell when a page load fails, and waits to be told to update', async () => {
    const sw = loadServiceWorker()
    let installDone: Promise<unknown> | undefined
    sw.handlers.install({ waitUntil: (p: Promise<unknown>) => { installDone = p } })
    await installDone
    expect(sw.self.skipWaiting).not.toHaveBeenCalled()
    sw.fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    const nav = new Request('https://app.test/?c=1')
    Object.defineProperty(nav, 'mode', { value: 'navigate' })
    const response = await sw.fire(nav)
    expect(await response!.text()).toBe('cached /offline')
    // The shell lives in this build's cache.
    expect([...sw.stores.keys()]).toEqual(['chutes-chat-shell-build-2'])
    sw.handlers.message({ data: { type: 'SKIP_WAITING' } })
    expect(sw.self.skipWaiting).toHaveBeenCalled()
  })

  it('keeps the offline page\'s fonts, and answers them from its cache only without a network', async () => {
    const page = readFileSync(path.join(process.cwd(), 'chat/public/offline.html'), 'utf8')
    const fonts = [...page.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1])
    expect(fonts).toHaveLength(2)
    const sw = loadServiceWorker()
    let installDone: Promise<unknown> | undefined
    sw.handlers.install({ waitUntil: (p: Promise<unknown>) => { installDone = p } })
    await installDone
    for (const font of fonts) {
      expect(await (await sw.fire(new Request(`https://app.test${font}`)))!.text()).toBe(`network ${font}`)
      sw.fetchMock.mockRejectedValueOnce(new TypeError('offline'))
      expect(await (await sw.fire(new Request(`https://app.test${font}`)))!.text()).toBe(`cached ${font}`)
    }
    expect(await sw.fire(new Request('https://app.test/fonts/ibm-plex-sans-greek-wght-normal.woff2'))).toBeUndefined()
  })

  it('never answers a navigation with a response marked redirected', async () => {
    const sw = loadServiceWorker()
    const store = new Map<string, Response>()
    const redirected = new Response('offline page', { status: 200, headers: { 'Content-Type': 'text/html' } })
    Object.defineProperty(redirected, 'redirected', { value: true })
    // The fake cache hands out clones; this one stays the redirected response a real cache would keep.
    Object.defineProperty(redirected, 'clone', { value: () => redirected })
    store.set('/offline', redirected)
    sw.stores.set('chutes-chat-shell-build-2', store)
    sw.fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    const nav = new Request('https://app.test/library/')
    Object.defineProperty(nav, 'mode', { value: 'navigate' })
    const response = (await sw.fire(nav))!
    expect(response.redirected).toBe(false)
    expect(response.headers.get('Content-Type')).toBe('text/html')
    expect(await response.text()).toBe('offline page')
  })

  it('drops every cache of another build on activate, keeping its own shell', async () => {
    const sw = loadServiceWorker()
    let installed: Promise<unknown> | undefined
    sw.handlers.install({ waitUntil: (p: Promise<unknown>) => { installed = p } })
    await installed
    let done: Promise<unknown> | undefined
    sw.handlers.activate({ waitUntil: (p: Promise<unknown>) => { done = p } })
    await done
    expect(sw.caches.delete).toHaveBeenCalledWith('old-cache')
    expect(sw.caches.delete).toHaveBeenCalledWith('chutes-chat-shell-build-1')
    expect(sw.caches.delete).toHaveBeenCalledWith('chutes-chat-static-v1')
    expect(sw.caches.delete).not.toHaveBeenCalledWith('chutes-chat-shell-build-2')
    expect(sw.self.clients.claim).toHaveBeenCalled()
  })

  it('ignores a malformed build id', async () => {
    const sw = loadServiceWorker('https://app.test/sw.js?v=%3Cscript%3E')
    let installed: Promise<unknown> | undefined
    sw.handlers.install({ waitUntil: (p: Promise<unknown>) => { installed = p } })
    await installed
    expect([...sw.stores.keys()]).toEqual(['chutes-chat-shell-unversioned'])
  })
})

describe('serviceWorkerUrl', () => {
  it('puts the build id in the query', () => {
    expect(serviceWorkerUrl('abc123-def')).toBe('/sw.js?v=abc123-def')
    expect(serviceWorkerUrl('a b')).toBe('/sw.js?v=a%20b')
  })
})
