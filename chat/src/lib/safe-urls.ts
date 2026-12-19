/**
 * Server-supplied URLs the app navigates to: validated before use so
 * a compromised or misconfigured API can't send the browser elsewhere.
 *
 * - `authorize_url` (the step-up round-trip, `POST /api/chat/step-up/start`)
 *   must be https on the Chutes IdP origin (`PUBLIC_CHUTES_IDP_ORIGIN`,
 *   default https://api.chutes.ai). Sign-in itself is a navigation to the
 *   site's own OAuth start, which redirects to the IdP.
 * - `top_up_url` (the Chutes billing page) must be https on chutes.ai or a
 *   subdomain of it; anything else falls back to the known page.
 */

const DEFAULT_IDP_ORIGIN = 'https://api.chutes.ai'

export const TOP_UP_FALLBACK = 'https://chutes.ai/app/api/billing-balance'

/** The IdP origin the browser accepts sign-in redirects to. */
export function idpOrigin(): string {
  const raw = import.meta.env.PUBLIC_CHUTES_IDP_ORIGIN || DEFAULT_IDP_ORIGIN
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return DEFAULT_IDP_ORIGIN
    return url.origin
  } catch {
    return DEFAULT_IDP_ORIGIN
  }
}

export class UnsafeRedirectError extends Error {
  constructor() {
    super('The sign-in server returned an unexpected address. Please try again later.')
    this.name = 'UnsafeRedirectError'
  }
}

/** The IdP authorize URL, or UnsafeRedirectError when it isn't https on the IdP origin. */
export function validateAuthUrl(authUrl: unknown, origin = idpOrigin()): string {
  if (typeof authUrl !== 'string') throw new UnsafeRedirectError()
  let url: URL
  try {
    url = new URL(authUrl)
  } catch {
    throw new UnsafeRedirectError()
  }
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) {
    throw new UnsafeRedirectError()
  }
  return url.toString()
}

/** `top_up_url` when it's https on chutes.ai (or a subdomain); the known billing page otherwise. */
export function safeTopUpUrl(topUpUrl: unknown): string {
  if (typeof topUpUrl !== 'string' || !topUpUrl) return TOP_UP_FALLBACK
  try {
    const url = new URL(topUpUrl)
    const host = url.hostname.toLowerCase()
    const onChutes = host === 'chutes.ai' || host.endsWith('.chutes.ai')
    if (url.protocol !== 'https:' || !onChutes || url.username || url.password || url.port) return TOP_UP_FALLBACK
    return url.toString()
  } catch {
    return TOP_UP_FALLBACK
  }
}
