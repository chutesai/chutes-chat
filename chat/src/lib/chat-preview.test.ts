import { describe, expect, it } from 'vitest'
import { PREVIEW_MAX_LENGTH, plainTextPreview } from './chat-preview'

describe('plainTextPreview (sidebar preview line)', () => {
  it('turns a markdown reply into plain text', () => {
    const reply = '## Lisbon, food-first version\n\n1. **Day one**: pastéis de nata at *Manteigaria*\n2. **Day two**: Time Out Market'
    expect(plainTextPreview(reply)).toBe(
      'Lisbon, food-first version Day one: pastéis de nata at Manteigaria Day two: Time Out Market',
    )
  })

  it('drops reasoning blocks', () => {
    expect(plainTextPreview('<think>The user wants a list.</think>\n\nHere is the **list**.')).toBe('Here is the list.')
    expect(plainTextPreview('Answer first<think>still reasoning')).toBe('Answer first')
  })

  it('strips headings, emphasis and strikethrough', () => {
    expect(plainTextPreview('# Title\n### Sub ###\nSome **bold**, __strong__, *it*, _em_ and ~~gone~~ text')).toBe(
      'Title Sub Some bold, strong, it, em and gone text',
    )
    expect(plainTextPreview('Setext heading\n==============\nBody')).toBe('Setext heading Body')
  })

  it('keeps snake_case, arithmetic and lone asterisks intact', () => {
    expect(plainTextPreview('Call my_func_name with 2 * 3 * 4')).toBe('Call my_func_name with 2 * 3 * 4')
  })

  it('removes inline code backticks but keeps the code verbatim', () => {
    expect(plainTextPreview('Run `npm run **build**` then ``a ` b``')).toBe('Run npm run **build** then a ` b')
  })

  it('keeps fenced code text without the fences', () => {
    expect(plainTextPreview('Try this:\n```python\nprint("*hi*")\n```\nDone.')).toBe('Try this: print("*hi*") Done.')
  })

  it('keeps link text and drops URLs, images and reference definitions', () => {
    expect(plainTextPreview('See [the docs](https://example.com/a_(b)) and [MDN][mdn].\n\n[mdn]: https://developer.mozilla.org')).toBe(
      'See the docs and MDN.',
    )
    expect(plainTextPreview('![a chart](https://example.com/c.png) Chart above <https://example.com>')).toBe(
      'Chart above https://example.com',
    )
  })

  it('strips list, task and quote markers', () => {
    expect(plainTextPreview('- one\n* two\n+ three\n3) four\n- [x] done\n> quoted\n>> nested')).toBe(
      'one two three four done quoted nested',
    )
  })

  it('flattens tables without pipes or separator rows', () => {
    expect(plainTextPreview('| Dish | Price |\n|:---|---:|\n| Bacalhau | €14 |')).toBe('Dish · Price Bacalhau · €14')
    expect(plainTextPreview('a | b\n--|--\n1 | 2')).toBe('a · b 1 · 2')
  })

  it('removes citation markers and footnote references', () => {
    expect(plainTextPreview('Lisbon has 545,000 people [1][2], up 2% [3, 4] since 2011[^note] 【5†source】.')).toBe(
      'Lisbon has 545,000 people, up 2% since 2011.',
    )
    expect(plainTextPreview('Trams run late [1](https://example.com/a) and [2-3]: see above')).toBe('Trams run late and: see above')
  })

  it('removes HTML tags, horizontal rules and math delimiters; decodes entities', () => {
    expect(plainTextPreview('Line<br>break\n\n---\n\n<sup>2</sup> &amp; $$x^2$$ \\(y\\)')).toBe('Line break 2 & x^2 y')
  })

  it('turns escapes into the literal character', () => {
    expect(plainTextPreview('Not \\*emphasis\\* and a \\# hash')).toBe('Not *emphasis* and a # hash')
  })

  it('drops unpaired markers from a cut-off stream', () => {
    expect(plainTextPreview('The **first step is')).toBe('The first step is')
  })

  it('collapses whitespace to one line', () => {
    expect(plainTextPreview('  a\n\n\tb   c \r\n d ')).toBe('a b c d')
  })

  it('ellipsizes long text at a word boundary', () => {
    const long = 'word '.repeat(60)
    const preview = plainTextPreview(long)
    expect(preview.endsWith('…')).toBe(true)
    expect(preview.length).toBeLessThanOrEqual(PREVIEW_MAX_LENGTH + 1)
    expect(preview).toMatch(/^(word )+word…$/)
    expect(plainTextPreview('a'.repeat(150), 20)).toBe(`${'a'.repeat(20)}…`)
  })

  it('returns an empty string for markup-only or empty content', () => {
    expect(plainTextPreview('')).toBe('')
    expect(plainTextPreview('![img](x.png)\n\n---')).toBe('')
  })
})
