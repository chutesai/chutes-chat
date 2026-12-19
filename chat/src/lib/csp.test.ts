// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { buildCsp, buildTrustedTypesReportOnly, connectSources, cspDirectives, E2E_METADATA_SOURCES, generateNonce, staticSecurityHeaders } from './csp'

function directive(csp: string, name: string): string[] {
  const part = csp.split(';').map((p) => p.trim()).find((p) => p.split(' ')[0] === name)
  return part ? part.split(' ').slice(1) : []
}

describe('page CSP', () => {
  const csp = buildCsp({ nonce: 'abc123==', isDev: false, env: {} })

  it('allows scripts only by nonce + strict-dynamic, plus wasm for Argon2', () => {
    expect(directive(csp, 'script-src')).toEqual(["'nonce-abc123=='", "'strict-dynamic'", "'wasm-unsafe-eval'"])
    expect(csp).not.toContain("'unsafe-inline' 'strict-dynamic'")
    expect(directive(csp, 'script-src')).not.toContain("'unsafe-inline'")
    expect(directive(csp, 'script-src')).not.toContain("'unsafe-eval'")
  })

  it('adds unsafe-eval in dev only', () => {
    expect(directive(buildCsp({ nonce: 'n', isDev: true, env: {} }), 'script-src')).toContain("'unsafe-eval'")
  })

  it('locks base-uri and framing and drops data: sources', () => {
    expect(directive(csp, 'base-uri')).toEqual(["'none'"])
    expect(directive(csp, 'frame-ancestors')).toEqual(["'none'"])
    expect(directive(csp, 'object-src')).toEqual(["'none'"])
    expect(directive(csp, 'frame-src')).toEqual(["'none'"])
    expect(directive(csp, 'form-action')).toEqual(["'self'"])
    expect(csp).not.toContain('data:')
    expect(directive(csp, 'img-src')).toEqual(["'self'", 'blob:'])
    expect(directive(csp, 'font-src')).toEqual(["'self'"])
  })

  it('keeps style attributes working (no nonce in style-src)', () => {
    expect(directive(csp, 'style-src')).toEqual(["'self'", "'unsafe-inline'"])
  })

  it('static policy (files the proxy skips) has no nonce and no inline script', () => {
    const fixed = buildCsp({ isDev: false, env: {} })
    expect(directive(fixed, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"])
    expect(fixed).not.toContain('nonce-')
  })
})

describe('connect-src', () => {
  it('adds the https storage origins (the API is same-origin)', () => {
    const sources = connectSources({
      isDev: false,
      env: { FILE_STORAGE_ORIGIN: 'https://storage.googleapis.com/, https://c.example' },
    })
    expect(sources).toEqual(["'self'", ...E2E_METADATA_SOURCES, 'https://storage.googleapis.com', 'https://c.example'])
    expect(connectSources({ isDev: false })).toEqual(["'self'", ...E2E_METADATA_SOURCES])
  })

  it('names the two public documents the E2E verifier reads as exact paths, nothing host-wide', () => {
    expect(E2E_METADATA_SOURCES).toEqual(['https://api.chutes.ai/servers/tdx/measurements', 'https://api.chutes.ai/chutes/image_digests'])
    const sources = connectSources({ isDev: false })
    expect(sources).not.toContain('https://api.chutes.ai')
    expect(sources.filter((source) => source.startsWith('https://')).every((source) => new URL(source).pathname.length > 1)).toBe(true)
    // The static policy (workers, the attestation worker included) carries them too.
    expect(directive(buildCsp({ isDev: false, env: {} }), 'connect-src')).toEqual(["'self'", ...E2E_METADATA_SOURCES])
  })

  it('refuses a plain-http storage origin outside dev', () => {
    expect(() => connectSources({ isDev: false, env: { FILE_STORAGE_ORIGIN: 'http://minio.local:9000' } })).toThrow(/FILE_STORAGE_ORIGIN/)
    expect(connectSources({ isDev: true, env: { FILE_STORAGE_ORIGIN: 'http://minio.local:9000' } }))
      .toEqual(["'self'", ...E2E_METADATA_SOURCES, 'http://minio.local:9000'])
  })

  it('every directive is present in the page policy', () => {
    expect(Object.keys(cspDirectives({ nonce: 'n', isDev: false, env: {} }))).toEqual(expect.arrayContaining([
      'default-src', 'script-src', 'style-src', 'img-src', 'font-src', 'connect-src', 'media-src', 'worker-src',
      'manifest-src', 'frame-src', 'frame-ancestors', 'base-uri', 'form-action', 'object-src',
    ]))
  })
})

describe('Trusted Types (report-only)', () => {
  it('requires TT for script sinks and names the katex policy', () => {
    const tt = buildTrustedTypesReportOnly()
    expect(directive(tt, 'require-trusted-types-for')).toEqual(["'script'"])
    expect(directive(tt, 'trusted-types')).toContain('katex')
  })
})

describe('nonces', () => {
  it('are 128-bit base64 and never repeat', () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateNonce()))
    expect(seen.size).toBe(200)
    for (const nonce of seen) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/)
  })
})

describe('static headers', () => {
  it('include HSTS and COOP alongside the framing/sniffing/referrer headers', () => {
    const headers = Object.fromEntries(staticSecurityHeaders().map((h) => [h.key, h.value]))
    expect(headers['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains')
    expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin')
    expect(headers['X-Frame-Options']).toBe('DENY')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
    expect(headers['Referrer-Policy']).toBe('no-referrer')
  })
})
