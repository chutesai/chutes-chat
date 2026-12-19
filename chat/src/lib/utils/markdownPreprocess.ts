/**
 * Pre-process chat content before handing it to a CommonMark / GFM
 * markdown renderer.
 *
 * Line-start labels like `[Note]:` or `[Nadia]:` (roleplay-style
 * character tags; this transform is not applied to general chat output,
 * where reference-style links are legitimate) collide with CommonMark's
 * link-reference-definition syntax
 * (https://spec.commonmark.org/0.30/#link-reference-definitions). When
 * `[Label]: <url> "title"` is recognized as a definition the renderer
 * emits nothing for that line, and any later `[Label]` reference is
 * rewritten into a link. During an SSE stream the parser oscillates
 * between "looks like a definition" and "no longer valid" as the line
 * grows token by token, so:
 *
 *   - the streaming row's height jumps by one line every few chunks
 *     (the line either renders or is consumed as an invisible definition);
 *   - earlier `[Label]:` lines briefly turn into links with the brackets
 *     stripped;
 *   - auto-scroll snaps `scrollTop` against the unstable `scrollHeight`,
 *     which shifts every message above.
 *
 * Escaping the leading bracket so the parser sees `\[Label\]:` produces
 * literal `[Label]:` in the output and short-circuits the link-ref
 * definition machinery. Any standalone `[Label]` references in the
 * same document remain plain text because the corresponding definition
 * no longer exists.
 *
 * The transform is idempotent (an already-escaped `\[Label\]:` does
 * not re-match the regex) and content-preserving for everything else.
 */
export function escapeLinkReferenceDefinitions(content: string): string {
  if (!content) return content
  // Match [Label]: at the start of a line (CommonMark allows up to
  // three leading spaces before a definition). The negative lookbehind
  // for `\` keeps the transform idempotent so already-escaped content
  // doesn't accumulate extra backslashes on every render pass.
  //
  // Fence-aware: lines inside a fenced code block (``` or ~~~) are left
  // untouched, otherwise a `[1]: https://…` line inside a code block would be
  // rewritten to `\[1\]:` and the backslashes would render literally. A fence
  // opens on its first marker line and closes on the next line whose marker
  // uses the same character; an unterminated fence (common mid-stream) keeps
  // the trailing lines "inside", which is the correct behavior for code.
  const lines = content.split('\n')
  const fence: FenceState = { char: null, len: 0 }
  for (let i = 0; i < lines.length; i += 1) {
    // Fence marker lines never match the link-ref-def pattern anyway.
    if (stepFenceState(fence, lines[i])) continue
    if (fence.char !== null) continue
    lines[i] = lines[i].replace(/^( {0,3})(?<!\\)\[([^\]\n]+)\]:/, '$1\\[$2\\]:')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Fenced-code-block tracking shared by the escape transform above and the
// streaming boundary finder below, so both agree on what "inside a fence"
// means (including the unterminated-fence-stays-open mid-stream behavior).
// ---------------------------------------------------------------------------

interface FenceState {
  char: '`' | '~' | null
  len: number
}

/**
 * Advance the fence state across one line. Returns true when the line is a
 * fence marker line (which itself belongs to the block it opens/closes).
 * CommonMark: a closing fence uses the same character as the opener and is
 * at least as long; a shorter/different run stays inside the block.
 */
function stepFenceState(state: FenceState, line: string): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line)
  if (!match) return false
  const run = match[1]
  const marker = run[0] as '`' | '~'
  if (state.char === null) {
    state.char = marker
    state.len = run.length
  } else if (marker === state.char && run.length >= state.len) {
    state.char = null
    state.len = 0
  }
  return true
}

const BLANK_LINE_RE = /^[ \t]*$/
// The live tail must begin a fresh top-level block: column 0, not a
// list marker (`-`/`*`/`+`), blockquote (`>`), table pipe (`|`), or raw-HTML
// opener (`<` — type-1 HTML blocks may span blank lines). Requiring a fully
// non-indented first character also rules out indented-code and loose-list
// continuations in one check.
const SAFE_TAIL_START_RE = /^[^\s\-*+>|<]/
const ORDERED_LIST_MARKER_RE = /^\d{1,9}[.)]/

function isSafeTailStart(line: string): boolean {
  return SAFE_TAIL_START_RE.test(line) && !ORDERED_LIST_MARKER_RE.test(line)
}

// Never end the stable prefix on a list item, blockquote line, or
// (potential) table row — splitting at a blank line that sits INSIDE a loose
// list, multi-paragraph list item, or table changes how those blocks parse.
// The contains-`|` test over-rejects prose containing pipes, which is fine:
// a false negative only means "keep rendering live".
function isHazardousPrefixEnd(line: string): boolean {
  const trimmed = line.trimStart()
  if (/^[-*+]/.test(trimmed)) return true
  if (ORDERED_LIST_MARKER_RE.test(trimmed)) return true
  if (trimmed.startsWith('>')) return true
  if (trimmed.includes('|')) return true
  return false
}

/**
 * Find the last character offset at which streaming markdown content can
 * be split into `[stable prefix | live tail]` without changing how either
 * half renders. During an SSE stream the whole accumulated message re-parses
 * every time the deferred snapshot advances — O(message) work per frame,
 * quadratic over the life of one reply. Splitting at a render-neutral
 * boundary lets the prefix parse once (memoized) while only the tail
 * re-parses per frame.
 *
 * A boundary is a run of blank lines OUTSIDE fenced code blocks, and the
 * rules are deliberately conservative because a false negative only costs
 * performance (fall back to rendering everything live) while a false
 * positive changes rendering:
 *   - the first non-blank line AFTER the split must satisfy
 *     {@link isSafeTailStart} (verified hazard: naive `\n\n` splitting breaks
 *     loose lists and multi-paragraph list items);
 *   - the last non-blank line BEFORE the split must not satisfy
 *     {@link isHazardousPrefixEnd};
 *   - content containing footnote syntax (`[^`) never splits — footnote
 *     definitions legitimately pair with references across distant blocks.
 *
 * Returns the offset where the live tail starts (`prefix = slice(0, n)`,
 * `tail = slice(n)`), or 0 when there is no safe boundary — an empty prefix
 * means "render everything live".
 *
 * Callers that also apply {@link escapeLinkReferenceDefinitions} must escape
 * the WHOLE document first and split the escaped string, so the escape's
 * fence tracking sees full context. Escaping is idempotent, so this is safe
 * to repeat per render. Escaping every link-reference definition outside
 * fences is also what makes a blank-line split safe from the "definition in
 * the tail, reference in the prefix" pairing problem.
 */
export function findStableStreamingBoundary(content: string): number {
  if (!content) return 0
  if (content.includes('[^')) return 0

  const lines = content.split('\n')
  const fence: FenceState = { char: null, len: 0 }
  let best = 0
  let lineStart = 0
  let prevNonBlankIdx = -1
  let prevNonBlankLine = ''

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (BLANK_LINE_RE.test(line)) {
      // Blank lines never alter fence state.
      lineStart += line.length + 1
      continue
    }
    if (
      prevNonBlankIdx !== -1 &&
      prevNonBlankIdx < i - 1 && // at least one blank line in between
      fence.char === null && // the blank run sits outside any fence
      isSafeTailStart(line) &&
      !isHazardousPrefixEnd(prevNonBlankLine)
    ) {
      best = lineStart
    }
    stepFenceState(fence, line)
    prevNonBlankIdx = i
    prevNonBlankLine = line
    lineStart += line.length + 1
  }

  return best
}

/**
 * Prepare model output for remark-math: `\[…\]` becomes a `$$` display
 * block and `\(…\)` becomes `$…$`, and a `$` directly before a digit (a
 * price: "$5 and $10") is escaped so it never opens inline math. Fenced
 * code blocks and inline code spans are left untouched.
 *
 * Linear time: every pass below is an `indexOf` scan that never
 * revisits text. A lazy regex (`/\\\[([\s\S]+?)\\\]/g`) rescans to the end
 * of the message from every unmatched opener, so a reply (or a shared chat)
 * full of `\[` with no `\]` would freeze the tab for seconds.
 */
export function normalizeMathDelimiters(content: string): string {
  if (!content || (!content.includes('\\') && !content.includes('$'))) return content
  const lines = content.split('\n')
  const fence: FenceState = { char: null, len: 0 }
  const out: string[] = []
  let chunk: string[] = []
  const flushChunk = () => {
    if (chunk.length === 0) return
    out.push(transformMathOutsideInlineCode(chunk.join('\n')))
    chunk = []
  }
  for (const line of lines) {
    const isFenceLine = stepFenceState(fence, line)
    if (isFenceLine || fence.char !== null) {
      flushChunk()
      out.push(line)
      continue
    }
    chunk.push(line)
  }
  flushChunk()
  return out.join('\n')
}

/**
 * Replace every `open … close` span (at least one character inside, the
 * nearest `close` wins) with `wrap(inner)`. Same matches as the lazy regex
 * `/open([\s\S]+?)close/g`, in one pass: once no `close` follows an opener,
 * no later opener can have one either, so the scan stops.
 */
function replaceDelimited(text: string, open: string, close: string, wrap: (inner: string) => string): string {
  let out = ''
  let pos = 0
  for (;;) {
    const start = text.indexOf(open, pos)
    if (start === -1) break
    const end = text.indexOf(close, start + open.length + 1)
    if (end === -1) break
    out += text.slice(pos, start) + wrap(text.slice(start + open.length, end))
    pos = end + close.length
  }
  return pos === 0 ? text : out + text.slice(pos)
}

/** Escape a `$` directly before a digit (not already escaped, not part of `$$`). */
function escapePriceDollars(text: string): string {
  let out = ''
  let last = 0
  for (let i = text.indexOf('$'); i !== -1; i = text.indexOf('$', i + 1)) {
    const next = text.charCodeAt(i + 1)
    if (!(next >= 48 && next <= 57)) continue // not a digit (NaN at the end)
    const prev = i > 0 ? text[i - 1] : ''
    if (prev === '\\' || prev === '$') continue
    out += text.slice(last, i) + '\\$'
    last = i + 1
  }
  return last === 0 ? text : out + text.slice(last)
}

function transformProse(text: string): string {
  if (!text) return text
  let out = text
  if (out.includes('\\[')) out = replaceDelimited(out, '\\[', '\\]', (inner) => `\n$$\n${inner.trim()}\n$$\n`)
  if (out.includes('\\(')) out = replaceDelimited(out, '\\(', '\\)', (inner) => `$${inner.trim()}$`)
  if (out.includes('$')) out = escapePriceDollars(out)
  return out
}

/**
 * Transform the prose between inline code spans; the spans stay verbatim.
 * A span is a backtick run, the non-backtick text after it, and the next
 * backtick run (or, with no closing run anywhere after, a lone run of two or
 * more backticks): the same spans `text.split(/(`+[^`]*`+)/g)` found.
 */
function transformMathOutsideInlineCode(text: string): string {
  let out = ''
  let proseStart = 0
  let i = text.indexOf('`')
  while (i !== -1) {
    let runEnd = i
    while (text.charCodeAt(runEnd) === 96) runEnd += 1
    const close = text.indexOf('`', runEnd)
    let spanEnd: number
    if (close !== -1) {
      spanEnd = close
      while (text.charCodeAt(spanEnd) === 96) spanEnd += 1
    } else if (runEnd - i >= 2) {
      spanEnd = runEnd
    } else {
      break
    }
    out += transformProse(text.slice(proseStart, i)) + text.slice(i, spanEnd)
    proseStart = spanEnd
    i = close === -1 ? -1 : text.indexOf('`', spanEnd)
  }
  return out + transformProse(text.slice(proseStart))
}
