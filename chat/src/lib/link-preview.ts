/**
 * A chat page's link preview (layouts/ChatShell.astro): the Open Graph and Twitter card tags Discord, Slack, X,
 * iMessage and other link unfurlers read, and the page's canonical address.
 *
 * Every page shows the same image, chat/public/og/chutes-chat.png (1200 x 630, drawn by chat/scripts/og-image.mjs). Its
 * address carries a digest of its bytes (astro.chat.config.mjs), so a new image gets a new address past every
 * unfurler's cache. All addresses are absolute under the deployment's own origin (the Astro `site`: chat.chutes.ai, or
 * CHAT_PUBLIC_ORIGIN for another deployment).
 *
 * A page without an address of its own names none: the 404 page (served at any missing path) and a shared chat's page.
 * The Worker serves one `/s/` page for every `/s/<id>` (chat/worker/index.ts), so every shared link shows the same
 * generic preview; the chat itself is encrypted under the key in the link's fragment, which never reaches a server.
 */

export const SITE_NAME = 'Chutes Chat'

export const PREVIEW_IMAGE = {
  path: '/og/chutes-chat.png',
  width: 1200,
  height: 630,
  type: 'image/png',
  alt: 'The Chutes logo with the words Chutes Chat and Chat with open models',
} as const

export interface PreviewPage {
  /** The deployment's public origin (`https://chat.chutes.ai`). */
  origin: string | URL
  /** The page's own path (`/library/`), or null when it has no address of its own. */
  path: string | null
  title: string
  description: string
  /** The image's version (a digest of its bytes), added to its address. */
  imageVersion: string
}

/** One `<meta>`: its key attribute (`property` for Open Graph, `name` for Twitter), the key, and the content. */
export type MetaTag = readonly ['property' | 'name', string, string]

export interface LinkPreview {
  /** The `<link rel="canonical">` and `og:url` address, or null. */
  canonical: string | null
  meta: MetaTag[]
}

export function linkPreview({ origin, path, title, description, imageVersion }: PreviewPage): LinkPreview {
  const base = new URL(origin)
  if (base.pathname !== '/' || base.search || base.hash) throw new Error(`The preview origin ${base.href} is not an origin.`)
  const canonical = path === null ? null : new URL(path, base).href
  const image = new URL(`${PREVIEW_IMAGE.path}?v=${encodeURIComponent(imageVersion)}`, base).href
  return {
    canonical,
    meta: [
      ['property', 'og:type', 'website'],
      ['property', 'og:site_name', SITE_NAME],
      ['property', 'og:title', title],
      ['property', 'og:description', description],
      ...(canonical === null ? [] : [['property', 'og:url', canonical] as const]),
      ['property', 'og:image', image],
      ['property', 'og:image:type', PREVIEW_IMAGE.type],
      ['property', 'og:image:width', String(PREVIEW_IMAGE.width)],
      ['property', 'og:image:height', String(PREVIEW_IMAGE.height)],
      ['property', 'og:image:alt', PREVIEW_IMAGE.alt],
      ['name', 'twitter:card', 'summary_large_image'],
      ['name', 'twitter:title', title],
      ['name', 'twitter:description', description],
      ['name', 'twitter:image', image],
      ['name', 'twitter:image:alt', PREVIEW_IMAGE.alt],
    ],
  }
}
