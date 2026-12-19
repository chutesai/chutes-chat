import { afterEach, describe, expect, it, vi } from 'vitest'
import { idpOrigin, safeTopUpUrl, TOP_UP_FALLBACK, UnsafeRedirectError, validateAuthUrl } from './safe-urls'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('validateAuthUrl', () => {
  const ok = 'https://api.chutes.ai/idp/authorize?client_id=x&state=s'

  it('accepts https on the IdP origin', () => {
    expect(validateAuthUrl(ok)).toBe(ok)
  })

  it.each([
    ['http on the IdP host', 'http://api.chutes.ai/idp/authorize'],
    ['another origin', 'https://untrusted.example/idp/authorize'],
    ['a lookalike host', 'https://api.chutes.ai.untrusted.example/idp/authorize'],
    ['another chutes.ai host', 'https://chutes.ai/idp/authorize'],
    ['a non-default port', 'https://api.chutes.ai:8443/idp/authorize'],
    ['credentials in the URL', 'https://user:pw@api.chutes.ai/idp/authorize'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['a relative path', '/idp/authorize'],
    ['a fragment', '#chutes-authorize'],
    ['protocol-relative', '//untrusted.example/x'],
    ['not a string', { href: ok }],
  ])('rejects %s', (_label, value) => {
    expect(() => validateAuthUrl(value)).toThrow(UnsafeRedirectError)
  })

  it('follows PUBLIC_CHUTES_IDP_ORIGIN, https only', () => {
    vi.stubEnv('PUBLIC_CHUTES_IDP_ORIGIN', 'https://idp.staging.chutes.ai/')
    expect(idpOrigin()).toBe('https://idp.staging.chutes.ai')
    expect(validateAuthUrl('https://idp.staging.chutes.ai/idp/authorize')).toContain('idp.staging')
    expect(() => validateAuthUrl(ok)).toThrow(UnsafeRedirectError)
    vi.stubEnv('PUBLIC_CHUTES_IDP_ORIGIN', 'http://idp.example')
    expect(idpOrigin()).toBe('https://api.chutes.ai')
  })
})

describe('safeTopUpUrl', () => {
  it.each([
    'https://chutes.ai/app/api/billing-balance',
    'https://chutes.ai/app/billing?x=1',
    'https://app.chutes.ai/billing',
  ])('keeps %s', (url) => {
    expect(safeTopUpUrl(url)).toBe(new URL(url).toString())
  })

  it.each([
    'http://chutes.ai/app/api/billing-balance',
    'https://untrusted.example/billing',
    'https://chutes.ai.untrusted.example/billing',
    'https://otherchutes.ai/billing',
    'https://chutes.ai:444/billing',
    'https://u:p@chutes.ai/billing',
    'javascript:alert(1)',
    'data:text/html,x',
    '/relative',
    '',
    null,
    undefined,
    42,
  ])('falls back for %s', (url) => {
    expect(safeTopUpUrl(url)).toBe(TOP_UP_FALLBACK)
  })
})
