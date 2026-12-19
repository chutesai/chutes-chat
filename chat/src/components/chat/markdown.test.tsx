/**
 * Message markdown against hostile input: math renders through the limited
 * KaTeX path, links never carry a script URL, raw HTML stays text, and the
 * prose box clips its own paint.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ChatMarkdown } from './markdown'

const PAYLOADS = [
  '[a](javascript:alert(1))', '[b](JaVaScRiPt:alert(1))', '[c](java\tscript:alert(1))', '<javascript:alert(1)>',
  '[d](data:text/html,<script>alert(1)</script>)', '![e](javascript:alert(1))', '[f](//untrusted.example/x)', '[g](/s/abc#k=AAAA)',
  '<img src=x onerror=alert(1)>', '<a href="javascript:alert(1)">h</a>',
  '$$\\href{javascript:alert(1)}{x}$$', '$\\url{javascript:alert(1)}$', '$\\htmlStyle{position:fixed;top:0}{x}$', '$\\includegraphics{https://untrusted/x.png}$',
  '$\\color{red}\\rule{3000em}{3000em}$', '$$\\raisebox{-200em}{\\text{moved}}$$', '$$\\kern{-500em}\\text{x}$$', '$\\mathllap{\\rule{900em}{1em}}$',
  'x[^1]\n\n[^1]: note', '[i]: javascript:alert(1)\n\n[i]', 'www.untrusted.example', '[j](vbscript:x)', '[k](\x01javascript:alert(1))',
  '\\[ \\href{javascript:alert(1)}{x} \\]', '\\( \\includegraphics{x.png} \\)',
]

const SCRIPT_URL = /^\s*(javascript|vbscript|data):/i

describe('ChatMarkdown with hostile input', () => {
  it('never renders script URLs, images, raw HTML or trusted-only math', () => {
    for (const payload of PAYLOADS) {
      const { container, unmount } = render(<ChatMarkdown content={payload} />)
      for (const el of container.querySelectorAll('[href], [src]')) {
        const url = (el.getAttribute('href') ?? el.getAttribute('src') ?? '').replace(/[\u0000-\u001f]/g, '')
        expect(url, payload).not.toMatch(SCRIPT_URL)
      }
      expect(container.querySelector('img, script, iframe, object, embed'), payload).toBeNull()
      expect(container.querySelector('[onerror], [onload], [onclick]'), payload).toBeNull()
      for (const el of container.querySelectorAll<HTMLElement>('[style]')) {
        expect(el.getAttribute('style'), payload).not.toMatch(/position\s*:\s*fixed/)
      }
      unmount()
    }
  })

  it('renders math through KaTeX, with sizes capped', () => {
    const { container } = render(<ChatMarkdown content={'Rule: $\\rule{3000em}{3000em}$ and \\[ e^{i\\pi} = -1 \\]'} />)
    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.querySelector('.katex-display')).not.toBeNull()
    const rule = container.querySelector<HTMLElement>('.rule')!
    expect(rule.style.borderRightWidth).toBe('20em')
    expect(rule.style.borderTopWidth).toBe('20em')
  })

  it('shows a macro-expansion bomb as an inline error', () => {
    const { container } = render(<ChatMarkdown content={'$\\def\\a{\\a}\\a$'} />)
    expect(container.querySelector('.katex-error')).not.toBeNull()
  })

  it('keeps message prose inside its own box', () => {
    const css = readFileSync(path.resolve(__dirname, '../../styles/globals.css'), 'utf8')
    const block = css.match(/\.chat-prose\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/contain:\s*paint/)
    expect(block).toMatch(/overflow:\s*hidden/)
    const { container } = render(<ChatMarkdown content="x" />)
    expect(container.firstElementChild).toHaveClass('chat-prose')
  })
})
