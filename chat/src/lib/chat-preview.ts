import { stripReasoningForHistory } from './message-history'

/**
 * The sidebar's one-line preview of a message: plain text, never markdown
 * syntax. Reasoning (`<think>`) is dropped; headings, emphasis, inline code,
 * links (their text is kept), images, list and quote markers, table pipes,
 * citation markers like [1], HTML tags and escapes are stripped; whitespace
 * collapses to single spaces and the result is cut at a word boundary with
 * an ellipsis. Code inside backticks or fences keeps its text verbatim.
 */

export const PREVIEW_MAX_LENGTH = 100

// Placeholders (Unicode private use) for text that must come out verbatim.
const OPEN = '\uE000'
const CLOSE = '\uE001'
const TOKEN = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g')

const FENCE = /^\s{0,3}(`{3,}|~{3,})/
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{1,}:?\s*\|\s*$/
const THEMATIC_BREAK = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const SETEXT_UNDERLINE = /^\s{0,3}=+\s*$/
const REFERENCE_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s*\S+/

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' }

function ellipsize(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  if (space > 0 && space >= max - 24) cut = cut.slice(0, space)
  return `${cut.replace(/[\s.,;:!?·–—-]+$/, '')}…`
}

/** Plain-text preview of a message's markdown (one line, at most `max` characters plus "…"). */
export function plainTextPreview(markdown: string, max: number = PREVIEW_MAX_LENGTH): string {
  const literals: string[] = []
  const protect = (text: string) => `${OPEN}${literals.push(text) - 1}${CLOSE}`

  let text = stripReasoningForHistory(markdown || '').replace(/[\uE000\uE001]/g, '')
  // LaTeX math delimiters \( \) \[ \] (before escapes, which they look like).
  text = text.replace(/\\[()[\]]/g, ' ')
  // Backslash escapes stand for the literal character.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~<$])/g, (_, ch: string) => protect(ch))

  // Block level, line by line.
  const lines = text.split(/\r?\n/)
  const isTable = lines.some((line) => TABLE_SEPARATOR.test(line))
  const out: string[] = []
  let fence: string | null = null
  for (const raw of lines) {
    const fenceMatch = FENCE.exec(raw)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null
      else out.push(protect(raw))
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]
      continue
    }
    if (TABLE_SEPARATOR.test(raw) || THEMATIC_BREAK.test(raw) || SETEXT_UNDERLINE.test(raw) || REFERENCE_DEFINITION.test(raw)) continue
    let line = raw
      .replace(/^(\s{0,3}>\s?)+/, '')
      .replace(/^\s{0,3}#{1,6}(\s+|$)/, '')
      .replace(/\s+#+\s*$/, '')
      .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
    if (isTable && line.includes('|')) {
      line = line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(' · ')
    }
    out.push(line)
  }
  text = out.join('\n')

  // Inline.
  text = text
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks: string, code: string) => protect(code.trim()))
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^)]*\))*\)/g, ' ')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, ' ')
    // Citation markers ([1], [1, 2], [1-3], also linked: [1](url)) and
    // footnote references ([^1], 【1†source】).
    .replace(/\[\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\](?:\((?:[^()]|\([^)]*\))*\))?/g, '')
    .replace(/\[\^[^\]]+\]/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
    // Math delimiters (the formula's text stays).
    .replace(/\$\$/g, ' ')
  for (let pass = 0; pass < 3; pass += 1) {
    text = text
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2')
      .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
  }
  // Markers left unpaired (a cut-off stream, stray backticks).
  text = text.replace(/\*{2,}|_{2,}|~{2,}|`+/g, '')

  // Protected text can hold placeholders of its own (an escape in a code span).
  for (let depth = 0; depth < 4 && text.includes(OPEN); depth += 1) {
    text = text.replace(TOKEN, (_, index: string) => literals[Number(index)] ?? '')
  }
  text = text
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_, name: string) => ENTITIES[name])
    .replace(/\s+/g, ' ')
    // A removed marker leaves a space before punctuation ("people [1], up").
    .replace(/ ([,.;:!?])(?=\s|$)/g, '$1')
    .trim()
  return ellipsize(text, max)
}
