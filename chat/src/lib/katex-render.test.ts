import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Element as HastElement, ElementContent } from 'hast'
import {
  _resetKatexPolicyForTests,
  KATEX_OPTIONS,
  KATEX_TRUSTED_TYPES_POLICY,
  renderMath,
} from './katex-render'

function flatten(nodes: ElementContent[]): HastElement[] {
  const out: HastElement[] = []
  const walk = (node: ElementContent) => {
    if (node.type !== 'element') return
    out.push(node)
    node.children.forEach(walk)
  }
  nodes.forEach(walk)
  return out
}

const styleOf = (el: HastElement) => String(el.properties?.style ?? '')

afterEach(() => {
  delete (globalThis as { trustedTypes?: unknown }).trustedTypes
  _resetKatexPolicyForTests()
  vi.restoreAllMocks()
})

describe('KaTeX options', () => {
  it('renders untrusted math with size and expansion limits', () => {
    expect(KATEX_OPTIONS).toMatchObject({ trust: false, maxSize: 20, maxExpand: 200, throwOnError: false })
  })

  it('renders a formula as KaTeX markup (hast, no HTML string)', () => {
    const nodes = renderMath('e^{i\\pi} + 1 = 0', true)
    const elements = flatten(nodes)
    expect(elements[0].properties?.className).toContain('katex-display')
    expect(elements.some((el) => el.tagName === 'math')).toBe(true)
  })

  it('caps user-specified sizes at 20em', () => {
    const elements = flatten(renderMath('\\color{red}\\rule{3000em}{3000em}', false))
    const rule = elements.find((el) => (el.properties?.className as string[] | undefined)?.includes('rule'))!
    expect(styleOf(rule)).toContain('border-right-width:20em')
    expect(styleOf(rule)).toContain('border-top-width:20em')
    const lapped = flatten(renderMath('\\mathllap{\\rule{900em}{1em}}', false))
    for (const el of lapped) {
      for (const [, size] of styleOf(el).matchAll(/width:(\d+(?:\.\d+)?)em/g)) expect(Number(size)).toBeLessThanOrEqual(20)
    }
  })

  it('never produces links, images or trusted-only commands', () => {
    for (const source of [
      '\\href{javascript:alert(1)}{x}',
      '\\url{javascript:alert(1)}',
      '\\htmlStyle{position:fixed;top:0}{x}',
      '\\htmlClass{custom}{x}',
      '\\htmlId{x}{y}',
      '\\htmlData{foo=bar}{x}',
      '\\includegraphics{https://untrusted.example/x.png}',
    ]) {
      const elements = flatten(renderMath(source, false))
      expect(elements.some((el) => el.tagName === 'a' || el.tagName === 'img'), source).toBe(false)
      expect(elements.some((el) => /position\s*:\s*fixed/.test(styleOf(el))), source).toBe(false)
      expect(elements.some((el) => el.properties?.href || el.properties?.src), source).toBe(false)
    }
  })

  it('stops macro-expansion bombs quickly, as an inline error', () => {
    const started = performance.now()
    const bomb = '\\def\\a{\\b\\b}\\def\\b{\\c\\c}\\def\\c{\\d\\d}\\def\\d{xx}' + '\\a'.repeat(200)
    for (const source of ['\\def\\a{\\a}\\a', bomb]) {
      const [node] = renderMath(source, false) as HastElement[]
      expect(node.properties?.className).toContain('katex-error')
    }
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe('the katex Trusted Types policy', () => {
  it('parses KaTeX output through a policy named "katex"', () => {
    const created: string[] = []
    const createHTML = vi.fn()
    ;(globalThis as { trustedTypes?: unknown }).trustedTypes = {
      createPolicy(name: string, rules: { createHTML: (input: string) => string }) {
        created.push(name)
        return {
          createHTML(input: string) {
            createHTML(input)
            const html = rules.createHTML(input)
            return { toString: () => html }
          },
        }
      },
    }
    const nodes = renderMath('x^2', false)
    expect(created).toEqual([KATEX_TRUSTED_TYPES_POLICY])
    expect(KATEX_TRUSTED_TYPES_POLICY).toBe('katex')
    expect(createHTML).toHaveBeenCalledTimes(1)
    expect(createHTML.mock.calls[0][0]).toMatch(/^<span class="katex"/)
    expect(flatten(nodes)[0].properties?.className).toContain('katex')
    // One policy, created once.
    renderMath('y^2', false)
    expect(created).toHaveLength(1)
  })

  it('refuses anything that is not KaTeX output', () => {
    let rules: { createHTML: (input: string) => string } | null = null
    ;(globalThis as { trustedTypes?: unknown }).trustedTypes = {
      createPolicy(_name: string, r: { createHTML: (input: string) => string }) {
        rules = r
        return { createHTML: (input: string) => r.createHTML(input) }
      },
    }
    renderMath('x', false)
    expect(() => rules!.createHTML('<img src=x onerror=alert(1)>')).toThrow(/not KaTeX output/)
  })

  it('never assigns innerHTML', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')
    expect(descriptor?.set).toBeTypeOf('function')
    const setter = vi.fn()
    Object.defineProperty(Element.prototype, 'innerHTML', { ...descriptor, set: setter })
    try {
      // The spy sees assignments, on templates too (rehype-katex's route).
      document.createElement('template').innerHTML = '<b>x</b>'
      expect(setter).toHaveBeenCalledTimes(1)
      setter.mockClear()
      renderMath('\\frac{a}{b}', true)
      renderMath('\\sqrt{2}', false)
    } finally {
      Object.defineProperty(Element.prototype, 'innerHTML', descriptor!)
    }
    expect(setter).not.toHaveBeenCalled()
  })

  it('renders the source text when there is no DOMParser (server rendering)', () => {
    const original = globalThis.DOMParser
    // @ts-expect-error simulating a server environment
    delete globalThis.DOMParser
    try {
      const [node] = renderMath('a+b', false) as HastElement[]
      expect(node.tagName).toBe('code')
      expect(node.children).toEqual([{ type: 'text', value: 'a+b' }])
    } finally {
      globalThis.DOMParser = original
    }
  })
})
