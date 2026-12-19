/**
 * Content-Security-Policy builder, used by the chat Worker (chat/worker/index.ts): pages get a fresh nonce per
 * request, set on every script of the page by the Worker's HTMLRewriter; the build's own files (/_astro/*, /sw.js,
 * /offline.html, /icons, /fonts) get the static policy.
 *
 * The app holds decryption keys in the page, so an XSS would expose every user's history: no third-party script,
 * style, font, frame or connect origin is allowed, and nothing here may be loosened to add analytics or widgets.
 *
 * - script-src 'nonce-…' 'strict-dynamic': only the page's scripts that carry this request's nonce (Astro's island
 *   loader and the page's module scripts), and the modules they import. No 'self' or 'unsafe-inline' (both are
 *   ignored next to 'strict-dynamic' anyway). 'wasm-unsafe-eval' lets Argon2id (hash-wasm, bundled) compile its
 *   WebAssembly; 'unsafe-eval' is added only for a development policy.
 * - style-src 'self' 'unsafe-inline': React style attributes (KaTeX lays out math with them) and Astro's inline
 *   island style. A nonce here would make browsers ignore 'unsafe-inline' and break style attributes.
 * - img-src/media-src 'self' blob:: decrypted attachments render from blob: URLs; there are no remote images and no
 *   data: URLs.
 * - font-src 'self': the brand fonts (/fonts) and KaTeX's fonts (/_astro) are served from this origin.
 * - connect-src 'self' + FILE_STORAGE_ORIGIN (comma-separated origins of the bucket the browser PUTs/GETs encrypted
 *   blobs to with signed URLs; https only outside development). The API is same-origin (/api/chat). Plus the two
 *   public documents end-to-end encrypted inference verifies instances against (lib/e2e/attest-core.ts), as exact
 *   paths and nothing broader: a host-wide api.chutes.ai entry would let injected script post to any Chutes route.
 *   They carry no credentials and no content; Intel, NVIDIA and the instances are reached through our relay.
 * - worker-src 'self' blob:: the pdf.js and Argon2 workers and the service worker. A worker gets its CSP from its own
 *   script response, which is the static policy below ('self' + 'wasm-unsafe-eval', so hash-wasm can compile
 *   Argon2id inside the worker).
 * - frame-ancestors 'none' (+ X-Frame-Options DENY), base-uri 'none', form-action 'self', object-src 'none',
 *   frame-src 'none'.
 * The Chutes IdP sign-in is a top-level navigation through the site's own OAuth start, which CSP doesn't gate.
 */

type Env = Record<string, string | undefined>

export interface CspOptions {
  /** The request's nonce (pages). Omitted for the static policy. */
  nonce?: string
  isDev: boolean
  env?: Env
}

/**
 * Trusted Types policies the app may create: `katex` renders math (components/chat/markdown.tsx), `sw-register`
 * registers the service worker (components/pwa-manager.tsx). Vite's module loader assigns `script.src` directly,
 * which is why TT stays report-only.
 */
export const TRUSTED_TYPES_POLICIES = ['katex', 'sw-register']

/** The exact public documents the E2E verifier reads from api.chutes.ai. */
export const E2E_METADATA_SOURCES = [
  'https://api.chutes.ai/servers/tdx/measurements',
  'https://api.chutes.ai/chutes/image_digests',
]

export function connectSources({ isDev, env = {} }: Omit<CspOptions, 'nonce'>): string[] {
  const sources: string[] = ["'self'", ...E2E_METADATA_SOURCES]
  for (const raw of (env.FILE_STORAGE_ORIGIN || '').split(',')) {
    const value = raw.trim()
    if (!value) continue
    try {
      const origin = new URL(value).origin
      if (!origin.startsWith('https://') && !isDev) throw new Error('storage origin must be https')
      if (!sources.includes(origin)) sources.push(origin)
    } catch (err) {
      throw new Error(`FILE_STORAGE_ORIGIN: invalid origin ${JSON.stringify(value)} (${(err as Error).message})`)
    }
  }
  return sources
}

export function cspDirectives({ nonce, isDev, env = {} }: CspOptions): Record<string, string[]> {
  const scriptSrc = nonce
    ? [`'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'"]
    : ["'self'", "'wasm-unsafe-eval'"]
  if (isDev) scriptSrc.push("'unsafe-eval'")
  return {
    'default-src': ["'self'"],
    'script-src': scriptSrc,
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'blob:'],
    'font-src': ["'self'"],
    'connect-src': connectSources({ isDev, env }),
    'media-src': ["'self'", 'blob:'],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
    'frame-src': ["'none'"],
    'frame-ancestors': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'object-src': ["'none'"],
  }
}

function serialize(directives: Record<string, string[]>): string {
  return Object.entries(directives)
    .map(([directive, sources]) => (sources.length ? `${directive} ${sources.join(' ')}` : directive))
    .join('; ')
}

/** The Content-Security-Policy header value. */
export function buildCsp(options: CspOptions): string {
  return serialize(cspDirectives(options))
}

/**
 * Trusted Types, report-only: violations show up in the console (and as `securitypolicyviolation` events)
 * without blocking anything. Enforcing needs every sink to go through a policy first.
 */
export function buildTrustedTypesReportOnly(): string {
  return serialize({
    'require-trusted-types-for': ["'script'"],
    'trusted-types': [...TRUSTED_TYPES_POLICIES, "'allow-duplicates'"],
  })
}

/** A fresh, unguessable nonce (128 random bits, base64). */
export function generateNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** Headers every response carries, pages and static files alike. */
export function staticSecurityHeaders(): { key: string; value: string }[] {
  return [
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    // The OAuth callback URL can carry a one-time code; never leak it.
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    // Browsers ignore HSTS over plain http (local runs), so it's safe to always send.
    { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  ]
}
