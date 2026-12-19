import { describe, expect, it } from 'vitest'

import {
  escapeLinkReferenceDefinitions,
  findStableStreamingBoundary,
  normalizeMathDelimiters,
} from './markdownPreprocess'

describe('normalizeMathDelimiters', () => {
  it('turns \\[ \\] into a display block and \\( \\) into inline math', () => {
    expect(normalizeMathDelimiters('The area is \\(\\pi r^2\\).')).toBe('The area is $\\pi r^2$.')
    expect(normalizeMathDelimiters('Euler:\n\\[ e^{i\\pi} + 1 = 0 \\]\nDone')).toBe('Euler:\n\n$$\ne^{i\\pi} + 1 = 0\n$$\n\nDone')
  })

  it('escapes prices so they never open inline math', () => {
    expect(normalizeMathDelimiters('It costs $5 or $10.')).toBe('It costs \\$5 or \\$10.')
    expect(normalizeMathDelimiters('Math $x^2$ stays')).toBe('Math $x^2$ stays')
  })

  it('leaves code fences and inline code alone', () => {
    const fenced = '```\nprice = "$5" \\(x\\)\n```'
    expect(normalizeMathDelimiters(fenced)).toBe(fenced)
    expect(normalizeMathDelimiters('Use `$5` and \\(y\\)')).toBe('Use `$5` and $y$')
  })

  it('keeps the nearest closer, needs one character inside, and ignores unclosed openers', () => {
    expect(normalizeMathDelimiters('\\(a\\) and \\(b\\)')).toBe('$a$ and $b$')
    expect(normalizeMathDelimiters('\\(\\) stays')).toBe('\\(\\) stays')
    expect(normalizeMathDelimiters('open \\( never closed')).toBe('open \\( never closed')
    expect(normalizeMathDelimiters('``lone run`` and $5')).toBe('``lone run`` and \\$5')
    expect(normalizeMathDelimiters('`a` $5 `b')).toBe('`a` \\$5 `b')
    expect(normalizeMathDelimiters('$$5 and \\$5')).toBe('$$5 and \\$5')
  })

  // Lazy regexes rescan to the end of the text from every unmatched opener
  // (quadratic: 40k openers take seconds).
  it('runs in linear time on pathological input', () => {
    const inputs = [
      '\\['.repeat(40000) + ' $',
      '\\('.repeat(40000),
      '\\[ x'.repeat(20000) + '\\]',
      '`'.repeat(40000) + 'x',
      '` $'.repeat(30000),
      '$1'.repeat(40000),
    ]
    for (const input of inputs) {
      const started = performance.now()
      normalizeMathDelimiters(input)
      expect(performance.now() - started, input.slice(0, 12)).toBeLessThan(50)
    }
  })

  it('produces exactly what the lazy-regex reference produces', () => {
    // A regex reference implementation (quadratic on pathological input, fine on these short strings).
    const reference = (text: string) => text
      .split(/(`+[^`]*`+)/g)
      .map((part, index) => (index % 2 === 1 ? part : part
        .replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => ['', '$$', inner.trim(), '$$', ''].join('\n'))
        .replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner: string) => '$' + inner.trim() + '$')
        .replace(/(^|[^\\$])\$(?=\d)/g, (_m, before: string) => before + '\\$')))
      .join('')
    const alphabet = ['\\', '[', ']', '(', ')', '$', '`', '1', 'a', ' ', '\n', '\\[', '\\]', '\\(', '\\)', '``']
    let seed = 12345
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    for (let round = 0; round < 3000; round += 1) {
      let text = ''
      const length = 1 + Math.floor(random() * 24)
      for (let i = 0; i < length; i += 1) text += alphabet[Math.floor(random() * alphabet.length)]
      // No fence lines here: those are handled line by line before this step.
      if (/^ {0,3}(`{3,}|~{3,})/m.test(text)) continue
      expect(normalizeMathDelimiters(text), JSON.stringify(text)).toBe(
        text.includes('\\') || text.includes('$') ? reference(text) : text,
      )
    }
  })
})

describe('escapeLinkReferenceDefinitions', () => {
  it('escapes [Name]: roleplay tags at line start', () => {
    expect(escapeLinkReferenceDefinitions('[Nadia]: hello there')).toBe('\\[Nadia\\]: hello there')
  })

  it('is idempotent', () => {
    const once = escapeLinkReferenceDefinitions('[Nadia]: hello')
    expect(escapeLinkReferenceDefinitions(once)).toBe(once)
  })

  it('leaves lines inside fenced code blocks untouched', () => {
    const content = '```\n[1]: https://example.com\n```'
    expect(escapeLinkReferenceDefinitions(content)).toBe(content)
  })
})

describe('findStableStreamingBoundary', () => {
  const splitAt = (content: string) => {
    const boundary = findStableStreamingBoundary(content)
    return { boundary, prefix: content.slice(0, boundary), tail: content.slice(boundary) }
  }

  it('returns 0 for empty and short content', () => {
    expect(findStableStreamingBoundary('')).toBe(0)
    expect(findStableStreamingBoundary('hello')).toBe(0)
    expect(findStableStreamingBoundary('line one\nline two')).toBe(0)
  })

  it('splits prose paragraphs at the last blank line', () => {
    const content = 'para one\n\npara two\n\npara three'
    const { boundary, prefix, tail } = splitAt(content)
    expect(boundary).toBe(content.indexOf('para three'))
    expect(prefix).toBe('para one\n\npara two\n\n')
    expect(tail).toBe('para three')
    expect(prefix + tail).toBe(content)
  })

  it('treats whitespace-only lines as blank separators', () => {
    const content = 'one\n   \ntwo'
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('two'))
  })

  it('never splits a loose list, falling back to an earlier prose boundary', () => {
    const content = 'intro paragraph\n\nsecond intro\n\n- item one\n\n- item two'
    // Blank runs between list items are rejected (tail would start with a
    // list marker); the last safe boundary is before the prose paragraph.
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('second intro'))
  })

  it('returns 0 when the only blank lines sit inside a list', () => {
    expect(findStableStreamingBoundary('- item one\n\n- item two')).toBe(0)
  })

  it('does not split a multi-paragraph list item (indented continuation)', () => {
    expect(findStableStreamingBoundary('- item\n\n  continuation para')).toBe(0)
  })

  it('rejects ordered-list markers after the boundary', () => {
    expect(findStableStreamingBoundary('para\n\n1. item')).toBe(0)
    expect(findStableStreamingBoundary('para\n\n2) item')).toBe(0)
  })

  it('rejects blockquotes on either side of the boundary', () => {
    expect(findStableStreamingBoundary('> quoted\n\nafter')).toBe(0)
    expect(findStableStreamingBoundary('para\n\n> quote')).toBe(0)
  })

  it('rejects indented-code and raw-HTML tail starts', () => {
    expect(findStableStreamingBoundary('para\n\n    indented code')).toBe(0)
    expect(findStableStreamingBoundary('para\n\n<div>')).toBe(0)
  })

  it('ignores blank lines inside fenced code blocks', () => {
    const content = 'para one\n\npara two\n\n```js\ncode\n\nstill code\n```'
    // Splitting immediately before the fence is safe; the blank line INSIDE
    // the fence must not become the boundary.
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('```js'))
  })

  it('keeps blank lines after an unterminated fence inside the block', () => {
    const content = 'para\n\n```\ncode\n\nmore code'
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('```'))
  })

  it('allows splitting after a closed fence', () => {
    const content = '```\ncode\n```\n\nafter the fence'
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('after the fence'))
  })

  it('does not split tables', () => {
    const content = '| a | b |\n|---|---|\n| 1 | 2 |\n\nafter table'
    expect(findStableStreamingBoundary(content)).toBe(0)
  })

  it('never splits content containing footnote syntax', () => {
    expect(findStableStreamingBoundary('para one[^1]\n\npara two\n\n[^1]: the note')).toBe(0)
    expect(findStableStreamingBoundary('para one\n\n[^note]: definition\n\npara two')).toBe(0)
  })

  it('picks the LAST safe boundary', () => {
    const content = 'p1\n\np2\n\np3\n\np4'
    expect(findStableStreamingBoundary(content)).toBe(content.indexOf('p4'))
  })

  it('handles escaped [Name]: lines on both sides of the boundary', () => {
    const content = escapeLinkReferenceDefinitions('[Nadia]: hello\n\n[Mira]: reply')
    const { prefix, tail } = splitAt(content)
    expect(prefix).toBe('\\[Nadia\\]: hello\n\n')
    expect(tail).toBe('\\[Mira\\]: reply')
  })
})
