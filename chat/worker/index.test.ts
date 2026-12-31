// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { apiCookieNames, apiCookies, expiredSessionCookies, pageHandlers, signInRoute, themeFromCookie, upstreamTimeoutMs, type ChatEnv, type RewrittenElement } from './index';
import { IMAGE_UPSTREAM_TIMEOUT_MS, SUMMARIZE_UPSTREAM_TIMEOUT_MS } from './rules';
import { pageAsBuilt } from '../scripts/lib/manifest.mjs';

/**
 * The chat Worker. The Workers runtime's HTMLRewriter is not in Node: TestRewriter stands in for it on the start tags
 * the page handlers select (`tag` and `tag[attr="value"]`), so the rewritten HTML can be read back. `wrangler dev` runs
 * the real one.
 */
class TestRewriter {
  private handlers: Array<{ selector: string; element: (element: RewrittenElement) => void }> = [];
  on(selector: string, handler: { element: (element: RewrittenElement) => void }) { this.handlers.push({ selector, element: handler.element }); return this; }
  transform(response: Response): Response {
    const handlers = this.handlers;
    const body = response.text().then(html => html.replace(/<([a-z]+)\b([^>]*)>/gi, (tag, name: string, rest: string) => {
      const attributes = new Map<string, string>();
      for (const match of rest.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)) attributes.set(match[1]!.toLowerCase(), match[2] ?? '');
      let removed = false;
      const element: RewrittenElement = {
        getAttribute: key => attributes.get(key) ?? null,
        setAttribute: (key, value) => attributes.set(key, value),
        removeAttribute: key => attributes.delete(key),
        remove: () => { removed = true; },
      };
      let matched = false;
      for (const { selector, element: handle } of handlers) {
        const parsed = /^([a-z]+)(?:\[([a-z-]+)="([^"]*)"\])?$/.exec(selector)!;
        if (parsed[1] !== name.toLowerCase() || (parsed[2] && attributes.get(parsed[2]) !== parsed[3])) continue;
        matched = true;
        handle(element);
      }
      if (!matched) return tag;
      if (removed) return '';
      return `<${name}${[...attributes].map(([key, value]) => ` ${key}="${value}"`).join('')}>`;
    }));
    const stream = new ReadableStream({ async start(controller) { controller.enqueue(new TextEncoder().encode(await body)); controller.close(); } });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
}

const PAGE = `<!DOCTYPE html><html lang="en"><head>
<meta name="color-scheme" content="light dark">
<meta name="theme-color" data-theme-color="light" media="(prefers-color-scheme: light)" content="#f3f0e8">
<meta name="theme-color" data-theme-color="dark" media="(prefers-color-scheme: dark)" content="#191e23">
<link rel="canonical" href="https://chat.chutes.ai/">
<meta property="og:title" content="Chutes Chat">
<meta property="og:image" content="https://chat.chutes.ai/og/chutes-chat.png?v=0123456789ab">
<meta name="twitter:card" content="summary_large_image">
<script>(function installStaleAssetReload(win) {})(window);</script>
<link rel="modulepreload" href="/_astro/root.js">
<link rel="stylesheet" href="/_astro/ChatShell.css">
</head><body><script>(()=>{ self.Astro = {} })();</script><astro-island component-url="/_astro/root.js"></astro-island>
<script type="module" src="/_astro/page.js"></script></body></html>`;

const assets = vi.fn(async (request: Request) => {
  const { pathname } = new URL(request.url);
  const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', etag: '"built"', 'content-length': String(body.length) } });
  if (['/', '/signin/', '/s/', '/library/'].includes(pathname)) return html(PAGE);
  // The asset server answers a file's .html address at its bare one (html_handling auto-trailing-slash).
  if (pathname === '/offline.html') return new Response(null, { status: 307, headers: { location: '/offline' } });
  if (pathname === '/offline') return html('<!doctype html><html><body>offline</body></html>');
  if (pathname === '/_astro/root.js') return new Response('export {}', { headers: { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=0, must-revalidate' } });
  if (pathname === '/sw.js') return new Response('self.addEventListener("fetch", () => {})', { headers: { 'content-type': 'text/javascript' } });
  if (pathname === '/manifest.webmanifest') return new Response('{}', { headers: { 'content-type': 'application/octet-stream' } });
  if (pathname === '/fonts/ibm-plex-sans-latin-wght-normal.woff2') return new Response('font', { headers: { 'content-type': 'font/woff2' } });
  if (pathname === '/og/chutes-chat.png') {
    if (request.headers.has('range')) return new Response('pn', { status: 206, headers: { 'content-type': 'image/png', 'content-range': 'bytes 0-1/3' } });
    return new Response('png', { headers: { 'content-type': 'image/png' } });
  }
  if (pathname === '/.well-known/chutes-chat-manifest.json') return new Response('{"schema":"chutes-chat-manifest/1"}\n', { headers: { 'content-type': 'application/json', etag: '"m"' } });
  return html('<!doctype html><html><head></head><body>404</body></html>', 404);
});

let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
let env: ChatEnv;
beforeEach(() => {
  vi.stubGlobal('HTMLRewriter', TestRewriter);
  upstream = vi.fn<typeof fetch>(async () => Response.json({ backend: true }));
  vi.stubGlobal('fetch', upstream);
  env = { BACKEND_ORIGIN: 'https://chat-api.example', EDGE_SHARED_SECRET: 'edge-secret', FILE_STORAGE_ORIGIN: 'https://chat-files.storage.googleapis.com', ASSETS: { fetch: assets } };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  assets.mockClear();
});

const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => worker.fetch(new Request(`https://chat.chutes.ai${path}`, { method, headers }), env);
const directive = (csp: string, name: string) => csp.split(';').map(part => part.trim()).find(part => part.split(' ')[0] === name)?.split(' ').slice(1) ?? [];
const nonceOf = (csp: string) => /'nonce-([^']+)'/.exec(csp)?.[1];

function expectSecurityHeaders(response: Response) {
  expect(response.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
  expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
  expect(response.headers.get('x-robots-tag')).toMatch(/^noindex, nofollow/);
}

describe('pages', () => {
  it('get a fresh nonce on every script and module preload, and the page CSP with that nonce', async () => {
    const first = await get('/signin/');
    const second = await get('/signin/');
    const csp = first.headers.get('content-security-policy')!;
    const nonce = nonceOf(csp)!;
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonceOf(second.headers.get('content-security-policy')!)).not.toBe(nonce);
    expect(directive(csp, 'script-src')).toEqual([`'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'"]);
    expect(directive(csp, 'connect-src')).toEqual([
      "'self'",
      'https://api.chutes.ai/servers/tdx/measurements',
      'https://api.chutes.ai/chutes/image_digests',
      'https://chat-files.storage.googleapis.com',
    ]);
    expect(directive(csp, 'base-uri')).toEqual(["'none'"]);
    expect(directive(csp, 'frame-ancestors')).toEqual(["'none'"]);
    expect(first.headers.get('content-security-policy-report-only')).toContain("require-trusted-types-for 'script'");
    const html = await first.text();
    const scripts = html.match(/<script\b[^>]*>/g)!;
    expect(scripts).toHaveLength(3);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
    expect(html).toContain(`<link rel="modulepreload" href="/_astro/root.js" nonce="${nonce}">`);
    // Only the page's own markup changed.
    expect(html).toContain('<link rel="stylesheet" href="/_astro/ChatShell.css">');
    await second.text();
  });

  it('without a cookie differ from the build only by the nonce attribute (chat/scripts/verify-deployment.mjs)', async () => {
    const response = await get('/');
    const nonce = nonceOf(response.headers.get('content-security-policy')!)!;
    const served = Buffer.from(await response.text());
    expect(pageAsBuilt(served, nonce).toString()).toBe(PAGE);
  });

  it('are never stored, never indexed and carry every security header', async () => {
    const response = await get('/');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();
    expectSecurityHeaders(response);
    await response.text();
  });

  it.each([
    ['dark', 'dark'], ['light', 'light'],
  ] as const)('are drawn in the %s theme from the cookie, with its color-scheme and theme-color', async (cookie, theme) => {
    const html = await (await get('/', { cookie: `chutes-session-token=x; chutes_chat_theme=${cookie}` })).text();
    expect(html).toContain(`<html lang="en" data-theme="${theme}">`);
    expect(html).toContain(`<meta name="color-scheme" content="${theme}">`);
    const colours = html.match(/<meta name="theme-color"[^>]*>/g)!;
    expect(colours).toHaveLength(1);
    expect(colours[0]).toContain(`content="${theme === 'dark' ? '#191e23' : '#f3f0e8'}"`);
    expect(colours[0]).not.toContain('media=');
  });

  it('follow the system theme without a cookie (or with an unknown value)', async () => {
    for (const headers of [{}, { cookie: 'chutes_chat_theme=purple' }] as Array<Record<string, string>>) {
      const html = await (await get('/', headers)).text();
      expect(html).toContain('<html lang="en">');
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html.match(/<meta name="theme-color"[^>]*>/g)).toHaveLength(2);
    }
  });

  it('serve /s/<id> from the share page, private and never indexed or archived', async () => {
    const response = await get('/s/AbC_123-xyz');
    expect(response.status).toBe(200);
    expect(assets.mock.calls.at(-1)![0].url).toBe('https://chat.chutes.ai/s/');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(nonceOf(response.headers.get('content-security-policy')!)).toBeTruthy();
    expect(await response.text()).toContain('nonce=');
    // The share page's own path is the same.
    expect((await get('/s/')).headers.get('cache-control')).toBe('private, no-store');
  });

  it.each([
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'Twitterbot/1.0',
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  ])('answer a link unfurler (%s) as any browser: a 200 page with its preview tags, no redirect', async userAgent => {
    for (const path of ['/', '/library/', '/s/AbC_123-xyz']) {
      const response = await get(path, { 'user-agent': userAgent });
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      const html = await response.text();
      expect(html).toContain('<meta property="og:image" content="https://chat.chutes.ai/og/chutes-chat.png?v=0123456789ab">');
      expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    }
  });

  it('serve a missing page as the 404 page with its own nonce', async () => {
    const response = await get('/nowhere/');
    expect(response.status).toBe(404);
    const nonce = nonceOf(response.headers.get('content-security-policy')!);
    expect(nonce).toBeTruthy();
    expect(response.headers.get('cache-control')).toBe('no-store');
    await response.text();
  });
});

describe('the build’s files', () => {
  it('get the static CSP; a found /_astro file is immutable', async () => {
    const response = await get('/_astro/root.js');
    const csp = response.headers.get('content-security-policy')!;
    expect(directive(csp, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp).not.toContain('nonce-');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expectSecurityHeaders(response);
  });

  it('never keep a missing /_astro file (an earlier deployment’s)', async () => {
    const response = await get('/_astro/gone.js');
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // The 404 page for a module request is not a page: no nonce policy.
    expect(response.headers.get('content-security-policy')).not.toContain('nonce-');
  });

  it('always revalidate the service worker, with its own CSP', async () => {
    const response = await get('/sw.js');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(response.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(directive(response.headers.get('content-security-policy')!, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it('serve the offline page with the static policy (it has no script), at /offline as the asset server answers it', async () => {
    const response = await get('/offline');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).not.toContain('nonce-');
    expect(directive(response.headers.get('content-security-policy')!, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(await response.text()).not.toContain('nonce=');
    const redirect = await get('/offline.html');
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('location')).toBe('/offline');
  });

  it('serve the release manifest as built, never stored; a missing bundle is the 404 page, never stored', async () => {
    const manifest = await get('/.well-known/chutes-chat-manifest.json');
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toBe('{"schema":"chutes-chat-manifest/1"}\n');
    expect(manifest.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(manifest.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(manifest);
    const bundle = await get('/.well-known/chutes-chat-manifest.sigstore.json');
    expect(bundle.status).toBe(404);
    expect(bundle.headers.get('cache-control')).toBe('no-store');
    await bundle.text();
  });

  it('keep the link preview image a day, at any version of its address; a missing one is never stored', async () => {
    const response = await get('/og/chutes-chat.png?v=0123456789ab', { 'user-agent': 'Twitterbot/1.0' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(directive(response.headers.get('content-security-policy')!, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expectSecurityHeaders(response);
    expect(await response.text()).toBe('png');
    const part = await get('/og/chutes-chat.png', { 'user-agent': 'facebookexternalhit/1.1', range: 'bytes=0-1' });
    expect(part.status).toBe(206);
    expect(part.headers.get('cache-control')).toBe('public, max-age=86400');
    await part.text();
    const missing = await get('/og/other.png');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    await missing.text();
  });

  it('serve the web app manifest as a manifest, and fonts as they are', async () => {
    expect((await get('/manifest.webmanifest')).headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    const font = await get('/fonts/ibm-plex-sans-latin-wght-normal.woff2');
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expectSecurityHeaders(font);
  });
});

describe('the API', () => {
  it('reaches the backend with chat’s cookies only, the edge secret and the visitor’s address', async () => {
    const response = await get('/api/chat/session', {
      cookie: 'chutes-session-token=parent-domain; __Host-chutes_chat_session=chat-session; _ga=x; __Host-chutes_chat_oauth_state=sealed; chutes_chat_theme=dark; chutes_chat_session=unprefixed',
      'cf-connecting-ip': '203.0.113.9',
      'x-chutes-edge': 'spoofed',
    });
    expect(await response.json()).toEqual({ backend: true });
    const forwarded = upstream.mock.calls[0]![0] as Request;
    expect(forwarded.url).toBe('https://chat-api.example/api/chat/session');
    // Over https only the __Host- cookies, which a sibling .chutes.ai host can't plant.
    expect(forwarded.headers.get('cookie')).toBe('__Host-chutes_chat_session=chat-session; __Host-chutes_chat_oauth_state=sealed');
    expect(forwarded.headers.get('x-chutes-edge')).toBe('edge-secret');
    expect(forwarded.headers.get('x-chutes-client-ip')).toBe('203.0.113.9');
    expectSecurityHeaders(response);
  });

  it('sends no Cookie header at all when none of chat’s cookies is there', async () => {
    await get('/api/chat/models', { cookie: 'chutes-session-token=parent-domain; _ga=x' });
    expect((upstream.mock.calls[0]![0] as Request).headers.has('cookie')).toBe(false);
  });

  it('drops a cookie sent twice (one of them planted), in one Cookie header or across two', async () => {
    await get('/api/chat/session', { cookie: '__Host-chutes_chat_session=real; __Host-chutes_chat_session=planted; __Host-chutes_chat_oauth_state=s' });
    expect((upstream.mock.calls[0]![0] as Request).headers.get('cookie')).toBe('__Host-chutes_chat_oauth_state=s');
    // Two Cookie headers (joined with "; " here, as Node's fetch joins them): the session name is in the header
    // twice, so neither passes.
    const twice = new Headers();
    twice.append('cookie', '__Host-chutes_chat_session=real; chutes-session-token=parent-domain');
    twice.append('cookie', 'chutes-session-token=other; __Host-chutes_chat_session=planted');
    await worker.fetch(new Request('https://chat.chutes.ai/api/chat/session', { headers: twice }), env);
    expect((upstream.mock.calls[1]![0] as Request).headers.has('cookie')).toBe(false);
    // Joined with ", " (as a runtime may join repeated headers): two pairs still carry the session name, so it is
    // dropped; and a cookie that only follows a comma is never carved out of the cookie before it.
    await get('/api/chat/session', { cookie: '__Host-chutes_chat_session=real; chutes-session-token=parent-domain, chutes-session-token=other; __Host-chutes_chat_session=planted' });
    expect((upstream.mock.calls[2]![0] as Request).headers.has('cookie')).toBe(false);
    await get('/api/chat/session', { cookie: 'a=1, __Host-chutes_chat_oauth_state=s' });
    expect((upstream.mock.calls[3]![0] as Request).headers.has('cookie')).toBe(false);
  });

  it.each([
    ['a comma in its name', 'x,__Host-chutes_chat_session=other'],
    ['a comma in its value', 'x=1,__Host-chutes_chat_session=other'],
  ])('never forwards a session carved out of a planted cookie with %s', async (_label, planted) => {
    // Signed out: no session reaches the API, the planted one included.
    await get('/api/chat/session', { cookie: `${planted}; __Host-chutes_chat_oauth_state=s` });
    const signedOut = (upstream.mock.calls[0]![0] as Request).headers.get('cookie');
    expect(signedOut).toBe('__Host-chutes_chat_oauth_state=s');
    // Signed in: the real session still passes; the planted cookie is no pair of that name, so it is not counted.
    await get('/api/chat/session', { cookie: `__Host-chutes_chat_session=real; ${planted}; __Host-chutes_chat_oauth_state=s` });
    const signedIn = (upstream.mock.calls[1]![0] as Request).headers.get('cookie');
    expect(signedIn).toBe('__Host-chutes_chat_session=real; __Host-chutes_chat_oauth_state=s');
    for (const forwarded of [signedOut, signedIn]) expect(forwarded).not.toContain('other');
  });

  it('keeps only chat’s cookies, each carried by one pair (unit)', () => {
    expect(apiCookies(null)).toBeNull();
    expect(apiCookies('a=1; b=2')).toBeNull();
    expect(apiCookies('__Host-chutes_chat_session=1')).toBe('__Host-chutes_chat_session=1');
    expect(apiCookies('chutes_chat_session=1; chutes_session=2')).toBeNull();
    expect(apiCookies('__Host-chutes_chat_session_x=1; x__Host-chutes_chat_session=2; __Host-chutes_chat_session')).toBeNull();
    expect(apiCookies(' __Host-chutes_chat_oauth_state=a=b ;__Host-chutes_chat_session=c')).toBe('__Host-chutes_chat_oauth_state=a=b; __Host-chutes_chat_session=c');
    // Only ";" separates: nothing is carved out of a name or value holding a comma.
    expect(apiCookies('x,__Host-chutes_chat_session=other')).toBeNull();
    expect(apiCookies('x=1,__Host-chutes_chat_session=other')).toBeNull();
    expect(apiCookies('x=1, __Host-chutes_chat_session=other')).toBeNull();
    // Two pairs of exactly the same name: neither passes.
    expect(apiCookies('__Host-chutes_chat_session=a; __Host-chutes_chat_session=b')).toBeNull();
    expect(apiCookies('__Host-chutes_chat_session=a; __Host-chutes_chat_session=b; __Host-chutes_chat_oauth_state=s')).toBe('__Host-chutes_chat_oauth_state=s');
    // The name inside another cookie's name or value is not a pair of that name: the real one passes.
    expect(apiCookies('__Host-chutes_chat_session=a; x=__Host-chutes_chat_session=b')).toBe('__Host-chutes_chat_session=a');
    expect(apiCookies('__Host-chutes_chat_session=a; x=1, __Host-chutes_chat_session=b')).toBe('__Host-chutes_chat_session=a');
  });

  it('takes the unprefixed cookies on http://localhost only (where __Host- cookies can’t be set)', async () => {
    await worker.fetch(new Request('http://localhost:8341/api/chat/session', { headers: { cookie: 'chutes_chat_session=local; chutes_chat_oauth_state=s; chutes-session-token=x' } }), env);
    expect((upstream.mock.calls[0]![0] as Request).headers.get('cookie')).toBe('chutes_chat_session=local; chutes_chat_oauth_state=s');
    expect([...apiCookieNames(new URL('https://chat.chutes.ai/'))].sort()).toEqual(['__Host-chutes_chat_oauth_state', '__Host-chutes_chat_session']);
    expect(apiCookieNames(new URL('http://chat.chutes.ai/')).has('chutes_chat_session')).toBe(false);
    expect(apiCookieNames(new URL('https://localhost/')).has('chutes_chat_session')).toBe(false);
  });

  it('keeps the request body, method and query, and streams the answer', async () => {
    upstream.mockImplementationOnce(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {}\n\n')); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } }));
    const response = await worker.fetch(new Request('https://chat.chutes.ai/api/chat/messages/send?x=1', { method: 'POST', body: '{"chat_id":"c"}', headers: { 'content-type': 'application/json', cookie: 'chutes_session=s' } }), env);
    const forwarded = upstream.mock.calls[0]![0] as Request;
    expect(forwarded.method).toBe('POST');
    expect(new URL(forwarded.url).search).toBe('?x=1');
    expect(await forwarded.text()).toBe('{"chat_id":"c"}');
    expect(await response.text()).toBe('data: {}\n\n');
  });

  it('answers /api and /api/ with a JSON 404 (no main-site redirect)', async () => {
    for (const path of ['/api', '/api/']) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ detail: 'Not Found' });
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('gives every answer the API’s CSP, beside a policy of the backend’s own', async () => {
    const API = "default-src 'none'; sandbox; frame-ancestors 'none'";
    upstream.mockImplementationOnce(async () => { throw new TypeError('connection refused'); });
    const unreachable = await get('/api/chat/models');
    expect(unreachable.status).toBe(502);
    expect(unreachable.headers.get('content-security-policy')).toBe(API);
    upstream.mockImplementationOnce(async () => Response.json({}, { headers: { 'content-security-policy': API } }));
    expect((await get('/api/chat/models')).headers.get('content-security-policy')).toBe(API);
    // A weaker policy from the backend (an HTML answer with script) is enforced together with the API's sandbox.
    upstream.mockImplementationOnce(async () => new Response('<script>x()</script>', { headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'unsafe-inline'" } }));
    expect((await get('/api/auth/oauth/callback')).headers.get('content-security-policy')).toBe(`script-src 'unsafe-inline', ${API}`);
  });

  it('waits longer for a summary and an image than the site’s 125 seconds', () => {
    expect(upstreamTimeoutMs('/api/chat/messages/summarize')).toBe(SUMMARIZE_UPSTREAM_TIMEOUT_MS);
    expect(SUMMARIZE_UPSTREAM_TIMEOUT_MS).toBeGreaterThanOrEqual(610_000);
    expect(upstreamTimeoutMs('/api/chat/images/generate')).toBe(IMAGE_UPSTREAM_TIMEOUT_MS);
    expect(upstreamTimeoutMs('/api/chat/messages/send')).toBe(125_000);
    expect(upstreamTimeoutMs('/api/chat/titles/generate')).toBe(125_000);
  });

  it('gives an end-to-end encrypted invoke the limit of what it carries (by its routing headers)', () => {
    const invoke = (headers: Record<string, string>) => upstreamTimeoutMs('/api/chat/e2e/invoke', new Headers(headers));
    expect(invoke({ 'X-E2E-Stream': 'true', 'X-E2E-Path': '/v1/chat/completions' })).toBe(125_000);
    expect(invoke({ 'X-E2E-Stream': 'false', 'X-E2E-Path': '/generate' })).toBe(IMAGE_UPSTREAM_TIMEOUT_MS);
    expect(invoke({ 'X-E2E-Stream': 'false', 'X-E2E-Path': '/edit' })).toBe(IMAGE_UPSTREAM_TIMEOUT_MS);
    expect(invoke({ 'X-E2E-Stream': 'false', 'X-E2E-Path': '/v1/chat/completions' })).toBe(SUMMARIZE_UPSTREAM_TIMEOUT_MS);
    expect(upstreamTimeoutMs('/api/chat/e2e/instances/x', new Headers())).toBe(125_000);
  });

  it.each([
    ['/api/chat/messages/summarize', 610_000],
    ['/api/chat/images/generate', 160_000],
    ['/api/chat/chats/', 125_000],
  ])('gives up on %s after %i ms without headers (504)', async (path, limit) => {
    vi.useFakeTimers();
    upstream.mockImplementation((input) => new Promise((_resolve, reject) => {
      (input as Request).signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    let settled: Response | null = null;
    const pending = worker.fetch(new Request(`https://chat.chutes.ai${path}`, { method: 'POST', body: '{}', headers: { cookie: '__Host-chutes_chat_session=s' } }), env).then(r => { settled = r; });
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    await pending;
    expect(settled!.status).toBe(504);
  });
});

describe('the sign-in limit', () => {
  function limited(success: boolean | 'throws') {
    const limit = vi.fn(async (_options: { key: string }) => {
      if (success === 'throws') throw new Error('limiter unavailable');
      return { success };
    });
    env.SIGN_IN_LIMITER = { limit };
    return limit;
  }

  it('counts the OAuth start and callback and the test sign-in; never sign-out or the session read', () => {
    const read = new Request('https://chat.chutes.ai/x'), write = new Request('https://chat.chutes.ai/x', { method: 'POST' });
    for (const path of ['/api/auth/oauth/start', '/api/auth/oauth/callback']) expect(signInRoute(read, path)).toBe(true);
    expect(signInRoute(write, '/api/chat/test/login')).toBe(true);
    expect(signInRoute(write, '/api/auth/logout')).toBe(false);
    for (const path of ['/api/chat/session', '/api/chat/models']) expect(signInRoute(read, path)).toBe(false);
  });

  it('lets a sign-out through even over the limit', async () => {
    const limit = limited(false);
    const response = await get('/api/auth/logout', {}, 'POST');
    expect(response.status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('sends an over-limit OAuth start back to the sign-in page', async () => {
    const limit = limited(false);
    const response = await get('/api/auth/oauth/start?next=%2Fauth%2Fcallback%2F', { 'cf-connecting-ip': '203.0.113.9' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/signin/?error=rate_limited');
    expect(response.headers.get('retry-after')).toBe('60');
    expect(limit).toHaveBeenCalledWith({ key: 'sign-in:203.0.113.9' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers an over-limit test sign-in 429', async () => {
    limited(false);
    const response = await get('/api/chat/test/login', {}, 'POST');
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ detail: 'Too many sign-in attempts. Try again in a minute.' });
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
  });

  it('lets the request through when the limiter can’t answer, or within the limit', async () => {
    limited('throws');
    expect((await get('/api/auth/oauth/start')).status).toBe(200);
    limited(true);
    expect((await get('/api/auth/oauth/callback?code=c&state=s')).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

describe('/auth/clear-site-data', () => {
  const post = (headers: Record<string, string>) => worker.fetch(new Request('https://chat.chutes.ai/auth/clear-site-data', { method: 'POST', headers }), env);

  it('clears the cache and storage and expires the chat cookies for a same-origin request', async () => {
    const response = await post({ 'sec-fetch-site': 'same-origin' });
    expect(response.status).toBe(204);
    // Not "cookies": that would end the chutes.ai sign-in of the parent domain too.
    expect(response.headers.get('clear-site-data')).toBe('"cache", "storage"');
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-chutes_chat_session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax',
      '__Host-chutes_chat_oauth_state=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax',
    ]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(response);
  });

  it('expires the unprefixed cookies too on http://localhost', () => {
    expect(expiredSessionCookies(new URL('http://localhost:8341/auth/clear-site-data'))).toEqual([
      '__Host-chutes_chat_session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax',
      '__Host-chutes_chat_oauth_state=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax',
      'chutes_chat_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
      'chutes_chat_oauth_state=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
    ]);
  });

  it('falls back to the Origin header when Sec-Fetch-Site is missing', async () => {
    expect((await post({ origin: 'https://chat.chutes.ai' })).status).toBe(204);
  });

  it.each([
    ['a cross-site request', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site (other subdomain) request', { 'sec-fetch-site': 'same-site' }],
    ['another origin', { origin: 'https://untrusted.example' }],
    ['no origin information at all', {}],
  ])('refuses %s (no sign-out CSRF)', async (_label, headers) => {
    const response = await post(headers);
    expect(response.status).toBe(403);
    expect(response.headers.get('clear-site-data')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('takes POST only', async () => {
    const response = await get('/auth/clear-site-data', { 'sec-fetch-site': 'same-origin' });
    expect(response.status).toBe(405);
    expect(response.headers.get('clear-site-data')).toBeNull();
  });
});

describe('page handlers (unit)', () => {
  function element(attributes: Record<string, string>) {
    const values = new Map(Object.entries(attributes));
    let removed = false;
    return {
      values, get removed() { return removed; },
      getAttribute: (key: string) => values.get(key) ?? null,
      setAttribute: (key: string, value: string) => values.set(key, value),
      removeAttribute: (key: string) => values.delete(key),
      remove: () => { removed = true; },
    };
  }

  it('read the theme cookie strictly', () => {
    expect(themeFromCookie(null)).toBe('system');
    expect(themeFromCookie('chutes_chat_theme=dark')).toBe('dark');
    expect(themeFromCookie('a=1; chutes_chat_theme=light; b=2')).toBe('light');
    expect(themeFromCookie('chutes_chat_theme=<script>')).toBe('system');
    expect(themeFromCookie('xchutes_chat_theme=dark')).toBe('system');
  });

  it('remove a stale data-theme for the system theme', () => {
    const html = element({ 'data-theme': 'dark' });
    const handle = pageHandlers('n', 'system').find(([selector]) => selector === 'html')![1];
    handle(html);
    expect(html.values.has('data-theme')).toBe(false);
  });
});
