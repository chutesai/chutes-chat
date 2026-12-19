// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { linkPreview, PREVIEW_IMAGE, type LinkPreview } from './link-preview'
import { pngSize } from '../../scripts/og-image.mjs'

const page = { title: 'Chutes Chat', description: "Chat with open models. Chats with TEE models are end-to-end encrypted. Chats and images are encrypted in your browser before they're stored.", imageVersion: '0123456789ab' }
const tag = (preview: LinkPreview, name: string) => preview.meta.filter(([, key]) => key === name).map(([, , content]) => content)

describe('link previews', () => {
  it('give a page every Open Graph and Twitter card tag, with absolute addresses under the origin', () => {
    const preview = linkPreview({ ...page, origin: 'https://chat.chutes.ai', path: '/library/' })
    const image = 'https://chat.chutes.ai/og/chutes-chat.png?v=0123456789ab'
    expect(preview.canonical).toBe('https://chat.chutes.ai/library/')
    expect(Object.fromEntries(preview.meta.map(([, key, content]) => [key, content]))).toEqual({
      'og:type': 'website',
      'og:site_name': 'Chutes Chat',
      'og:title': 'Chutes Chat',
      'og:description': page.description,
      'og:url': 'https://chat.chutes.ai/library/',
      'og:image': image,
      'og:image:type': 'image/png',
      'og:image:width': '1200',
      'og:image:height': '630',
      'og:image:alt': PREVIEW_IMAGE.alt,
      'twitter:card': 'summary_large_image',
      'twitter:title': 'Chutes Chat',
      'twitter:description': page.description,
      'twitter:image': image,
      'twitter:image:alt': PREVIEW_IMAGE.alt,
    })
    // Open Graph keys are `property` attributes, Twitter's are `name`.
    for (const [attribute, key] of preview.meta) expect(attribute).toBe(key.startsWith('og:') ? 'property' : 'name')
    expect(new Set(preview.meta.map(([, key]) => key)).size).toBe(preview.meta.length)
  })

  it('use the deployment’s own origin', () => {
    const preview = linkPreview({ ...page, origin: new URL('https://chat-staging.chutes.ai'), path: '/' })
    expect(preview.canonical).toBe('https://chat-staging.chutes.ai/')
    expect(tag(preview, 'og:image')).toEqual(['https://chat-staging.chutes.ai/og/chutes-chat.png?v=0123456789ab'])
    expect(tag(preview, 'twitter:image')).toEqual(['https://chat-staging.chutes.ai/og/chutes-chat.png?v=0123456789ab'])
  })

  it('name no address for a page without one of its own (a shared chat, the 404 page)', () => {
    const preview = linkPreview({ ...page, title: 'Shared chat · Chutes Chat', origin: 'https://chat.chutes.ai', path: null })
    expect(preview.canonical).toBeNull()
    expect(tag(preview, 'og:url')).toEqual([])
    expect(tag(preview, 'og:title')).toEqual(['Shared chat · Chutes Chat'])
    expect(tag(preview, 'og:image')).toEqual(['https://chat.chutes.ai/og/chutes-chat.png?v=0123456789ab'])
  })

  it('refuse an origin with a path', () => {
    expect(() => linkPreview({ ...page, origin: 'https://chat.chutes.ai/app/', path: '/' })).toThrow(/not an origin/)
  })

  it('point at the committed image: a 1200 x 630 PNG well under 300 KB', () => {
    const bytes = readFileSync(fileURLToPath(new URL(`../../public${PREVIEW_IMAGE.path}`, import.meta.url)))
    expect(pngSize(bytes)).toEqual({ width: PREVIEW_IMAGE.width, height: PREVIEW_IMAGE.height })
    expect(bytes.length).toBeLessThan(300 * 1024)
  })
})
