import { handleRequest, UPSTREAM_TIMEOUT_MS, type Env } from '../../worker/proxy';
import {
  IMAGE_UPSTREAM_TIMEOUT_MS,
  LOCAL_OAUTH_STATE_COOKIE,
  LOCAL_SESSION_COOKIE,
  OAUTH_STATE_COOKIE,
  SESSION_COOKIE,
  SUMMARIZE_UPSTREAM_TIMEOUT_MS,
} from './rules';
import { buildCsp, buildTrustedTypesReportOnly, generateNonce, staticSecurityHeaders } from '../src/lib/csp';
import { DEFAULT_THEME_MODE, parseThemeMode, THEME_COLOR, THEME_COOKIE, type ThemeMode } from '../src/lib/theme';

/**
 * The chat Worker (chat.chutes.ai). It runs first for every request (the Workers `run_worker_first` setting) and
 * answers each one as follows:
 *
 * - `/api/*`: the main site's fixed-origin proxy (worker/proxy.ts `handleRequest`: the edge secret and the visitor's
 *   address), with the Cookie header reduced to chat's own cookies first, so the `.chutes.ai` `chutes-session-token`
 *   and every other cookie of the parent domain never reach the API, and a cookie planted twice is dropped. The model
 *   routes that answer late get longer upstream limits. Sign-in routes are limited per visitor address.
 * - Pages (the build's HTML): a fresh nonce on every `<script>` (and module preload) and the page CSP with that nonce,
 *   the theme from the `chutes_chat_theme` cookie on `<html data-theme>` with its `color-scheme` and `theme-color`,
 *   never stored. `/s/<id>` is the `/s/` page (the id comes from the path, the key from `#k=`).
 * - The build's files (`/_astro/*`, `/sw.js`, the offline page, icons, fonts): the static CSP; a found `/_astro/` file
 *   is immutable, a missing one is never stored; `/sw.js` is always revalidated; the link preview image (`/og/`) is
 *   kept a day.
 * - Link unfurlers (Discordbot, Slackbot, Twitterbot, facebookexternalhit, iMessage) are answered as any browser:
 *   every page is a 200 with its preview tags (lib/link-preview.ts), since signing in happens in the page's script.
 * - `POST /auth/clear-site-data`: `Clear-Site-Data: "cache", "storage"` and the chat session cookie expired, for a
 *   same-origin sign-out.
 * - Every response: HSTS, COOP, X-Frame-Options, nosniff, no referrer, the permissions policy and noindex (an app,
 *   not a site); every API answer gets the API's `default-src 'none'; sandbox`, beside any policy of its own.
 */

/** The Workers rate-limiting binding (a `ratelimits` entry of the Worker's configuration). */
interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }

export interface ChatEnv extends Env {
  SIGN_IN_LIMITER?: RateLimit;
  /** Comma-separated origins of the files bucket (signed URLs), added to the page CSP's connect-src. */
  FILE_STORAGE_ORIGIN?: string;
}

const API_COOKIES: ReadonlySet<string> = new Set([SESSION_COOKIE, OAUTH_STATE_COOKIE]);
const LOCAL_API_COOKIES: ReadonlySet<string> = new Set([SESSION_COOKIE, OAUTH_STATE_COOKIE, LOCAL_SESSION_COOKIE, LOCAL_OAUTH_STATE_COOKIE]);

const isApi = (pathname: string) => pathname.startsWith('/api/');
const isBuildFile = (pathname: string) => pathname.startsWith('/_astro/');
const SHARE_PATH = /^\/s\/[^/]+\/?$/;
const SHARE_PAGE = '/s/';
const CLEAR_SITE_DATA_PATH = '/auth/clear-site-data';
/** The offline page: the build's /offline.html, which the asset server answers at /offline (the service worker's copy). */
const OFFLINE_PAGES: ReadonlySet<string> = new Set(['/offline', '/offline.html']);
const BUILD_FILE_CACHE = 'public, max-age=31536000, immutable';
/** The link preview image (chat/public/og/): its address in the pages carries a digest of its bytes (lib/link-preview.ts). */
const isPreviewImage = (pathname: string) => pathname.startsWith('/og/');
const PREVIEW_IMAGE_CACHE = 'public, max-age=86400';
const NOINDEX = 'noindex, nofollow';
const SIGN_IN_LIMITED = 'Too many sign-in attempts. Try again in a minute.';

const isHtml = (response: Response) => (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() === 'text/html';

/** http://localhost (or the loopback address): development and the e2e suite. */
export function isLocalHttp(url: URL): boolean {
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** The cookie names the API may receive on this origin. */
export function apiCookieNames(url: URL): ReadonlySet<string> {
  return isLocalHttp(url) ? LOCAL_API_COOKIES : API_COOKIES;
}

/**
 * `cookie` reduced to the API's own cookies (null when none is left).
 *
 * Only `;` separates cookies: a cookie another `.chutes.ai` host plants can hold a comma in its name or value
 * (`x,__Host-chutes_chat_session=…`, `x=1,__Host-chutes_chat_session=…`), and splitting on it would carve a pair out of
 * that cookie. Each pair's name is its text up to the first `=`; only a pair whose name is exactly an allowed name is
 * forwarded, and an allowed name that more than one pair carries is dropped entirely (which one is real can't be
 * told). A pair whose name merely contains an allowed name is neither forwarded nor counted, so text planted inside
 * another cookie can't sign anyone out: the `__Host-` names themselves can't be planted from a sibling host, since
 * browsers refuse a `__Host-` cookie with a Domain.
 */
export function apiCookies(cookie: string | null, allowed: ReadonlySet<string> = API_COOKIES): string | null {
  if (!cookie) return null;
  const pairs = cookie.split(';').map(part => part.trim()).filter(part => part.indexOf('=') > 0);
  const nameOf = (pair: string) => pair.slice(0, pair.indexOf('='));
  const count = new Map<string, number>();
  for (const pair of pairs) count.set(nameOf(pair), (count.get(nameOf(pair)) ?? 0) + 1);
  const kept = pairs.filter(pair => allowed.has(nameOf(pair)) && count.get(nameOf(pair)) === 1);
  return kept.length ? kept.join('; ') : null;
}

/** The request as the API may see it: the same request with only chat's cookies. */
export function withApiCookies(request: Request): Request {
  const headers = new Headers(request.headers);
  const cookie = apiCookies(request.headers.get('cookie'), apiCookieNames(new URL(request.url)));
  if (cookie) headers.set('cookie', cookie); else headers.delete('cookie');
  return new Request(request, { headers });
}

/**
 * Sign in with Chutes (the OAuth start and callback, `/api/auth/oauth/`) and the test-mode sign-in are limited per
 * visitor address at the edge. Sign-out is never limited (it must always be able to end a session), nor the session
 * read every page makes; the backend keeps its own limits.
 */
export const signInRoute = (_request: Request, pathname: string) =>
  pathname.startsWith('/api/auth/oauth/') || pathname === '/api/chat/test/login';

/**
 * Over the limit: a page navigation (the OAuth start and callback) goes back to the sign-in page with its
 * `rate_limited` notice; anything else is answered 429. A limiter that can't answer lets the request through.
 */
export async function signInLimit(request: Request, env: ChatEnv, pathname: string): Promise<Response | null> {
  if (!env.SIGN_IN_LIMITER || !signInRoute(request, pathname)) return null;
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown';
  let success = true;
  try { ({ success } = await env.SIGN_IN_LIMITER.limit({ key: `sign-in:${address}` })); } catch { success = true; }
  if (success) return null;
  const headers = { 'cache-control': 'no-store', 'retry-after': '60', 'x-robots-tag': NOINDEX };
  if (request.method === 'GET' && pathname.startsWith('/api/auth/oauth/')) {
    return new Response(null, { status: 303, headers: { ...headers, location: '/signin/?error=rate_limited' } });
  }
  return Response.json({ detail: SIGN_IN_LIMITED }, { status: 429, headers });
}

/**
 * The upstream limit of a chat API path (chat/worker/rules.ts). An end-to-end encrypted invoke (`/api/chat/e2e/invoke`)
 * is told apart by its routing headers, the only thing the relay can see of it: a stream answers at once, an image
 * cord takes as long as `/images/generate`, any other one-blob answer (a summary) as long as `/messages/summarize`.
 */
export function upstreamTimeoutMs(pathname: string, headers?: Headers): number {
  if (pathname === '/api/chat/messages/summarize') return SUMMARIZE_UPSTREAM_TIMEOUT_MS;
  if (pathname === '/api/chat/images/generate') return IMAGE_UPSTREAM_TIMEOUT_MS;
  if (pathname === '/api/chat/e2e/invoke' && headers) {
    if (headers.get('x-e2e-stream')?.toLowerCase() === 'true') return UPSTREAM_TIMEOUT_MS;
    const path = headers.get('x-e2e-path');
    if (path === '/generate' || path === '/edit') return IMAGE_UPSTREAM_TIMEOUT_MS;
    return SUMMARIZE_UPSTREAM_TIMEOUT_MS;
  }
  return UPSTREAM_TIMEOUT_MS;
}

/** The API's own CSP: on every /api answer (the edge's 404, 429, 502 and 504 too), beside any policy the backend sent. */
const API_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** The theme this browser last chose (lib/theme.ts keeps it in a cookie), for the first paint. */
export function themeFromCookie(cookie: string | null): ThemeMode {
  for (const part of (cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === THEME_COOKIE) return parseThemeMode(rest.join('=')) ?? DEFAULT_THEME_MODE;
  }
  return DEFAULT_THEME_MODE;
}

/** The headers every response carries (set where the response has none of its own). */
function secure(headers: Headers): void {
  for (const { key, value } of staticSecurityHeaders()) if (!headers.has(key)) headers.set(key, value);
  headers.set('x-robots-tag', NOINDEX);
}

function respond(response: Response, headers: Headers, body: BodyInit | null = response.body): Response {
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** Minimal element interface of the HTMLRewriter handlers (so they can be tested without the Workers runtime). */
export interface RewrittenElement {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): unknown;
  removeAttribute(name: string): unknown;
  remove(): unknown;
}

/**
 * The page's element handlers: the nonce on every script and module preload, and the theme. "system" leaves
 * `data-theme` unset (the stylesheet's prefers-color-scheme rule paints) and keeps both theme colours.
 */
export function pageHandlers(nonce: string, mode: ThemeMode): Array<[string, (element: RewrittenElement) => void]> {
  return [
    ['script', element => { element.setAttribute('nonce', nonce); }],
    ['link[rel="modulepreload"]', element => { element.setAttribute('nonce', nonce); }],
    ['html', element => { if (mode === 'system') element.removeAttribute('data-theme'); else element.setAttribute('data-theme', mode); }],
    ['meta[name="color-scheme"]', element => { element.setAttribute('content', mode === 'system' ? 'light dark' : mode); }],
    ['meta[name="theme-color"]', element => {
      if (mode === 'system') return;
      const which = element.getAttribute('data-theme-color');
      if (which === mode) { element.removeAttribute('media'); element.setAttribute('content', THEME_COLOR[mode]); } else element.remove();
    }],
  ];
}

interface HtmlRewriterLike {
  on(selector: string, handlers: { element(element: RewrittenElement): void }): HtmlRewriterLike;
  transform(response: Response): Response;
}
declare const HTMLRewriter: { new(): HtmlRewriterLike };

/** A page of the build, answered for this request: nonce CSP, theme, never stored. */
export function page(response: Response, request: Request, env: ChatEnv, options: { share?: boolean } = {}): Response {
  const nonce = generateNonce();
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  headers.set('content-security-policy', buildCsp({ nonce, isDev: false, env: { FILE_STORAGE_ORIGIN: env.FILE_STORAGE_ORIGIN } }));
  headers.set('content-security-policy-report-only', buildTrustedTypesReportOnly());
  headers.set('cache-control', options.share ? 'private, no-store' : 'no-store');
  headers.append('vary', 'cookie');
  secure(headers);
  if (options.share) headers.set('x-robots-tag', 'noindex, nofollow, noarchive');
  let rewriter = new HTMLRewriter();
  for (const [selector, element] of pageHandlers(nonce, themeFromCookie(request.headers.get('cookie')))) rewriter = rewriter.on(selector, { element });
  return rewriter.transform(respond(response, headers));
}

/**
 * The build's asset manifest (every served file's sha256 and the commit, written by `pnpm build:chat`) and the Sigstore
 * bundle of its Rekor entry (added by the release step, chat/scripts/release.mjs): both are files of the build, served
 * as they are and never stored, so a check (chat/scripts/verify-deployment.mjs) always reads the deployed release's.
 */
export const RELEASE_FILES: ReadonlySet<string> = new Set([
  '/.well-known/chutes-chat-manifest.json',
  '/.well-known/chutes-chat-manifest.sigstore.json',
]);

/**
 * A file of the build: the static CSP; `/_astro/` files immutable when found; the link preview image kept a day; the
 * service worker and the release files always revalidated.
 */
export function staticFile(response: Response, pathname: string, env: ChatEnv): Response {
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', buildCsp({ isDev: false, env: { FILE_STORAGE_ORIGIN: env.FILE_STORAGE_ORIGIN } }));
  if (isBuildFile(pathname)) headers.set('cache-control', response.status === 200 || response.status === 304 ? BUILD_FILE_CACHE : 'no-store');
  // Some unfurlers (facebookexternalhit) ask for a range: a part of the image is kept as the whole is.
  if (isPreviewImage(pathname)) headers.set('cache-control', [200, 206, 304].includes(response.status) ? PREVIEW_IMAGE_CACHE : 'no-store');
  if (pathname === '/sw.js') {
    headers.set('cache-control', 'no-cache, no-store, must-revalidate');
    headers.set('content-type', 'application/javascript; charset=utf-8');
  }
  if (RELEASE_FILES.has(pathname)) {
    headers.set('cache-control', 'no-store');
    if (response.ok) headers.set('content-type', 'application/json; charset=utf-8');
  }
  if (pathname === '/manifest.webmanifest' && response.ok) headers.set('content-type', 'application/manifest+json; charset=utf-8');
  secure(headers);
  return respond(response, headers);
}

function isSameOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

/**
 * `POST /auth/clear-site-data`: after an explicit sign-out the browser drops this origin's HTTP cache, Cache
 * Storage, localStorage, IndexedDB and service workers, in every tab, on top of the app's own cleanups
 * (lib/session-cleanup.ts). Same-origin requests only: another site must not be able to wipe a signed-in user's
 * session (a sign-out CSRF).
 */
export function clearSiteData(request: Request): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  secure(headers);
  if (request.method !== 'POST') {
    headers.set('allow', 'POST');
    return new Response(null, { status: 405, headers });
  }
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  // Not Clear-Site-Data "cookies": that would also end the chutes.ai sign-in of the parent domain.
  headers.set('clear-site-data', '"cache", "storage"');
  for (const cookie of expiredSessionCookies(new URL(request.url))) headers.append('set-cookie', cookie);
  return new Response(null, { status: 204, headers });
}

/**
 * The chat cookies expired with the attributes they were set with, so the browser forgets the session even when the
 * sign-out request itself didn't reach the backend.
 */
export function expiredSessionCookies(url: URL): string[] {
  const expired = [
    `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    `${OAUTH_STATE_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
  ];
  if (isLocalHttp(url)) {
    expired.push(
      `${LOCAL_SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`,
      `${LOCAL_OAUTH_STATE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`,
    );
  }
  return expired;
}

function notFoundApi(): Response {
  const headers = new Headers({ 'cache-control': 'no-store', 'content-security-policy': API_CSP });
  secure(headers);
  return Response.json({ detail: 'Not Found' }, { status: 404, headers });
}

export default {
  async fetch(request: Request, env: ChatEnv): Promise<Response> {
    const url = new URL(request.url), { pathname } = url;
    if (pathname === CLEAR_SITE_DATA_PATH) return clearSiteData(request);
    // The main site's /api and /api/ go to its account pages; chat has none.
    if (pathname === '/api' || pathname === '/api/') return notFoundApi();
    if (isApi(pathname)) {
      const limited = await signInLimit(request, env, pathname);
      const response = limited ?? await handleRequest(withApiCookies(request), env, fetch, { upstreamTimeoutMs: upstreamTimeoutMs(pathname, request.headers) });
      const headers = new Headers(response.headers);
      // Every API answer carries the API's policy: a policy of the backend's own is kept and this one is added beside it
      // (browsers enforce both), so no /api answer can run script on this origin, whatever the backend sends.
      if (headers.get('content-security-policy') !== API_CSP) headers.append('content-security-policy', API_CSP);
      secure(headers);
      return respond(response, headers);
    }
    const shareLink = (request.method === 'GET' || request.method === 'HEAD') && SHARE_PATH.test(pathname);
    const asset = await env.ASSETS.fetch(shareLink ? new Request(new URL(SHARE_PAGE, url), { method: request.method, headers: request.headers }) : request);
    if (isHtml(asset) && !OFFLINE_PAGES.has(pathname) && !isBuildFile(pathname)) return page(asset, request, env, { share: pathname.startsWith(SHARE_PAGE) });
    return staticFile(asset, pathname, env);
  },
};
