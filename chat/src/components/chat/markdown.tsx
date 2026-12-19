import React from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeHighlight from 'rehype-highlight'
import { Check, Copy } from 'lucide-react'
import { rehypeSafeKatex } from '@/lib/katex-render'
import { findStableStreamingBoundary, normalizeMathDelimiters } from '@/lib/utils/markdownPreprocess'

/**
 * Message markdown: GFM (tables, task lists, strikethrough, autolinks),
 * KaTeX math and highlight.js syntax highlighting, with a copy button on
 * code blocks. Raw HTML is never rendered (react-markdown escapes it), and
 * remote images are shown as links: the CSP allows no third-party image
 * origins, and a fetched image would tell its host the chat was opened.
 * Math goes through lib/katex-render.ts (size/expansion limits, no
 * innerHTML, the `katex` Trusted Types policy), and the prose wrapper clips
 * its own paint (`.chat-prose` in styles/globals.css), so a formula can't draw
 * over the rest of the page.
 */

type HastNode = { type?: string; value?: string; children?: HastNode[]; tagName?: string; properties?: Record<string, unknown> }

function hastText(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(hastText).join('')
}

function languageOf(node: HastNode | undefined): string | null {
  const code = node?.children?.find((child) => child.tagName === 'code')
  const className = code?.properties?.className
  const classes = Array.isArray(className) ? className.map(String) : typeof className === 'string' ? className.split(' ') : []
  const lang = classes.find((c) => c.startsWith('language-'))
  return lang ? lang.slice('language-'.length) : null
}

export function CopyButton({ text, label = 'Copy', className = '' }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = React.useState(false)
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard unavailable (insecure context / denied)
    }
  }
  return (
    <button
      type="button"
      onClick={onCopy}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-xs text-muted hover:bg-elevated hover:text-fg ${className}`}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

const components: Components = {
  pre({ node, children, ...rest }) {
    const text = hastText(node as HastNode).replace(/\n$/, '')
    const lang = languageOf(node as HastNode)
    return (
      <div className="group/code relative" data-testid="code-block">
        <div className="flex items-center justify-between border border-b-0 border-border bg-surface px-3 py-1">
          <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-copper">{lang ?? 'code'}</span>
          <CopyButton text={text} label="Copy code" />
        </div>
        <pre {...rest} className="!mt-0">{children}</pre>
      </div>
    )
  },
  a({ node: _node, children, href, ...rest }) {
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    )
  },
  img({ src, alt }) {
    const url = typeof src === 'string' ? src : ''
    if (!url) return <span>{alt ? `[${alt}]` : '[image]'}</span>
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow" title={url}>
        {alt ? `Image: ${alt}` : 'Image link'}
      </a>
    )
  },
}

const remarkPlugins = [remarkGfm, remarkMath]
const rehypePlugins = [rehypeSafeKatex, [rehypeHighlight, { detect: false }]] as React.ComponentProps<typeof Markdown>['rehypePlugins']

const MarkdownBlock = React.memo(function MarkdownBlock({ content }: { content: string }) {
  if (!content) return null
  return (
    <Markdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
      {content}
    </Markdown>
  )
})

/**
 * Render message markdown. While `streaming`, the text is split at a
 * render-neutral blank-line boundary so the stable prefix parses once and
 * only the live tail re-parses per update.
 */
export function ChatMarkdown({ content, streaming = false, className = '' }: {
  content: string
  streaming?: boolean
  className?: string
}) {
  const normalized = React.useMemo(() => normalizeMathDelimiters(content), [content])
  const split = streaming ? findStableStreamingBoundary(normalized) : 0
  const prefix = split > 0 ? normalized.slice(0, split) : ''
  const tail = split > 0 ? normalized.slice(split) : normalized
  return (
    <div className={`chat-prose ${className}`}>
      {prefix ? <MarkdownBlock content={prefix} /> : null}
      <MarkdownBlock content={tail} />
    </div>
  )
}
