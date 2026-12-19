/**
 * Math rendering for chat markdown: our replacement for rehype-katex.
 *
 * Message text is someone else's input (a model's reply, or a shared chat
 * anyone could have crafted), so KaTeX runs with:
 *   - `trust: false`: no \href, \url, \htmlStyle, \htmlClass, \includegraphics…
 *   - `maxSize: 20`: every user-specified size (\rule, \kern, \raisebox, …)
 *     is capped at 20em. Negative sizes aren't capped by KaTeX, so the
 *     message prose also clips its own paint (`contain: paint;
 *     overflow: hidden` on `.chat-prose`, styles/globals.css);
 *   - `maxExpand: 200`: macro-expansion bombs stop early with an error;
 *   - `throwOnError: false`, `strict: 'ignore'`: bad input renders as an
 *     inline error, never an exception.
 *
 * KaTeX returns an HTML string. rehype-katex turns it into hast in the
 * browser with `template.innerHTML` (hast-util-from-html-isomorphic), a
 * Trusted Types sink. Here the string is parsed with DOMParser (an inert
 * document: no scripts run, nothing loads) through a Trusted Types policy
 * named `katex`, which only ever sees KaTeX's own output, and converted with
 * hast-util-from-dom. No innerHTML anywhere. The CSP declares `katex` in its
 * (report-only) `trusted-types` list. Without Trusted Types (jsdom, older
 * browsers) the string goes to DOMParser directly; without DOMParser (server
 * rendering) the formula renders as its source text.
 */

import katex, { type KatexOptions } from 'katex'
import { fromDom } from 'hast-util-from-dom'
import type { Element, ElementContent, Nodes, Root, RootContent } from 'hast'

/** The options every formula is rendered with. */
export const KATEX_OPTIONS: Readonly<KatexOptions> = Object.freeze({
  trust: false,
  maxSize: 20,
  maxExpand: 200,
  throwOnError: false,
  strict: 'ignore',
})

/** The Trusted Types policy name; the CSP's `trusted-types` directive must list it. */
export const KATEX_TRUSTED_TYPES_POLICY = 'katex'

interface HtmlPolicy {
  createHTML(input: string): unknown
}

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createHTML: (input: string) => string }): HtmlPolicy
}

// Module-private: nothing outside this file can mint TrustedHTML with it.
// undefined = not created yet; null = unavailable (no Trusted Types, or the
// name was already taken, e.g. after a hot reload in dev).
let policy: HtmlPolicy | null | undefined

function katexPolicy(): HtmlPolicy | null {
  if (policy !== undefined) return policy
  policy = null
  const factory = (globalThis as { trustedTypes?: TrustedTypesFactory }).trustedTypes
  if (factory?.createPolicy) {
    try {
      policy = factory.createPolicy(KATEX_TRUSTED_TYPES_POLICY, {
        // Only KaTeX's rendered markup passes; anything else is a bug.
        createHTML: (input: string) => {
          if (!/^<span class="katex(?:-display|-error)?"/.test(input)) {
            throw new TypeError('katex policy: not KaTeX output')
          }
          return input
        },
      })
    } catch {
      policy = null
    }
  }
  return policy
}

let parser: DOMParser | null = null

/** KaTeX markup as hast, or null when there is no DOMParser (server rendering). */
function katexHtmlToHast(html: string): ElementContent[] | null {
  if (typeof DOMParser === 'undefined') return null
  parser ??= new DOMParser()
  const trusted = katexPolicy()
  const markup = (trusted ? trusted.createHTML(html) : html) as string
  const doc = parser.parseFromString(markup, 'text/html')
  const body = fromDom(doc.body) as Element
  return body.children
}

function textOf(node: Nodes): string {
  if (node.type === 'text') return node.value
  if ('children' in node) return (node.children as Nodes[]).map(textOf).join('')
  return ''
}

function errorSpan(source: string, error: unknown): Element {
  return {
    type: 'element',
    tagName: 'span',
    properties: { className: ['katex-error'], title: String(error) },
    children: [{ type: 'text', value: source }],
  }
}

/** Render one formula to hast (never throws). */
export function renderMath(source: string, displayMode: boolean): ElementContent[] {
  let html: string
  try {
    html = katex.renderToString(source, { ...KATEX_OPTIONS, displayMode })
  } catch (error) {
    // throwOnError: false covers parse errors; anything else lands here.
    return [errorSpan(source, error)]
  }
  try {
    return katexHtmlToHast(html) ?? [{
      type: 'element',
      tagName: 'code',
      properties: { className: ['math-source'] },
      children: [{ type: 'text', value: source }],
    }]
  } catch (error) {
    return [errorSpan(source, error)]
  }
}

function classesOf(node: Element): string[] {
  const className = node.properties?.className
  return Array.isArray(className) ? className.map(String) : []
}

const isMath = (classes: string[]) =>
  classes.includes('language-math') || classes.includes('math-display') || classes.includes('math-inline')

/** `<pre><code class="language-math">` (remark-math display math, or a ```math fence). */
function displayCodeOf(pre: Element): Element | null {
  if (pre.tagName !== 'pre') return null
  const elements = pre.children.filter((c): c is Element => c.type === 'element')
  if (elements.length !== 1 || elements[0].tagName !== 'code') return null
  return classesOf(elements[0]).includes('language-math') ? elements[0] : null
}

function transform(parent: Root | Element): void {
  const out: (RootContent | ElementContent)[] = []
  let changed = false
  for (const child of parent.children) {
    if (child.type !== 'element') {
      out.push(child)
      continue
    }
    const displayCode = displayCodeOf(child)
    if (displayCode) {
      out.push(...renderMath(textOf(displayCode), true))
      changed = true
      continue
    }
    const classes = classesOf(child)
    if (isMath(classes)) {
      out.push(...renderMath(textOf(child), classes.includes('math-display')))
      changed = true
      continue
    }
    transform(child)
    out.push(child)
  }
  if (changed) parent.children = out as typeof parent.children
}

/**
 * The rehype plugin: replaces remark-math's `math-inline` / `math-display`
 * elements (and ```math fences) with rendered KaTeX.
 */
export function rehypeSafeKatex() {
  return (tree: Root) => {
    transform(tree)
  }
}

/** Test hook: forget the policy (a fresh `trustedTypes` stub can be installed). */
export function _resetKatexPolicyForTests(): void {
  policy = undefined
}
