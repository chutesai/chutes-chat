import React from 'react'
import { Lock, MessageSquare, Search } from 'lucide-react'
import { shortModelName } from '@/lib/chutes-pricing'
import { getLocalSearchIndex, useSearchStatusStore } from '@/lib/search/search-controller'
import { makeSnippet, type SearchHit, type SnippetPart } from '@/lib/search/search-index'
import { chatDisplayTitle, useChatListStore } from '@/lib/stores/chatListStore'
import { Modal, Spinner, cn } from '../ui'

export interface SearchTarget {
  chatId: string
  messageId?: string
}

function Highlighted({ parts }: { parts: SnippetPart[] }) {
  return (
    <>
      {parts.map((part, i) => (part.highlight
        ? <mark key={i} className="bg-accent/20 px-0.5 text-fg">{part.text}</mark>
        : <React.Fragment key={i}>{part.text}</React.Fragment>))}
    </>
  )
}

function formatWhen(timestamp?: string): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
}

/**
 * Search across every chat (Ctrl/Cmd+K): a local, encrypted index of the
 * decrypted titles and messages. Opening a result loads the chat, switches
 * to the message's branch if needed, and scrolls to it.
 */
export function SearchDialog({ open, onClose, onOpenResult }: {
  open: boolean
  onClose: () => void
  onOpenResult: (target: SearchTarget) => void
}) {
  const [query, setQuery] = React.useState('')
  const [debounced, setDebounced] = React.useState('')
  const [selected, setSelected] = React.useState(0)
  const documentCount = useSearchStatusStore((s) => s.documentCount)
  const backfilling = useSearchStatusStore((s) => s.backfilling)
  const seenChats = useSearchStatusStore((s) => s.seenChats)
  const indexedChats = useSearchStatusStore((s) => s.indexedChats)
  const ready = useSearchStatusStore((s) => s.ready)
  const chats = useChatListStore((s) => s.chats)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const listRef = React.useRef<HTMLUListElement>(null)

  React.useEffect(() => {
    if (!open) return
    setQuery('')
    setDebounced('')
    setSelected(0)
    const t = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(t)
  }, [open])

  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 120)
    return () => clearTimeout(t)
  }, [query])

  // Re-run the query whenever the index changes (new messages, the backfill),
  // at most once per frame.
  const [indexVersion, setIndexVersion] = React.useState(0)
  React.useEffect(() => {
    if (!open || !ready) return
    const index = getLocalSearchIndex()
    if (!index) return
    let frame: number | null = null
    const unsubscribe = index.onChange(() => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        setIndexVersion((v) => v + 1)
      })
    })
    return () => {
      unsubscribe()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [open, ready])
  const [hits, setHits] = React.useState<SearchHit[]>([])
  React.useEffect(() => {
    const index = getLocalSearchIndex()
    setHits(index && debounced.trim().length >= 2 ? index.search(debounced, 40) : [])
  }, [debounced, indexVersion, documentCount, ready])

  React.useEffect(() => setSelected(0), [debounced])

  const queryTerms = React.useMemo(() => debounced.toLowerCase().split(/[\s\p{P}]+/u).filter((t) => t.length >= 2), [debounced])
  const titleOf = (chatId: string, fallback?: string) => {
    const chat = chats.find((c) => c.id === chatId)
    return chat ? chatDisplayTitle(chat) : (fallback || 'Untitled chat')
  }

  const open_ = (hit: SearchHit | undefined) => {
    if (!hit) return
    onOpenResult({ chatId: hit.chatId, messageId: hit.kind === 'message' ? hit.messageId : undefined })
    onClose()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelected((i) => Math.min(hits.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelected((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      open_(hits[selected])
    }
  }

  React.useEffect(() => {
    listRef.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])

  const activeId = hits[selected] ? `search-hit-${selected}` : undefined

  return (
    <Modal isOpen={open} onClose={onClose} labelledBy="search-dialog-title" className="max-w-2xl" testId="search-dialog">
      <h2 id="search-dialog-title" className="sr-only">Search chats</h2>
      <div className="flex items-center gap-2.5 border-b border-border px-4 py-3.5">
        <Search className="h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label="Search chats"
          aria-expanded={hits.length > 0}
          aria-controls="search-results"
          aria-activedescendant={activeId}
          placeholder="Search your chats"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-[15px] text-fg outline-hidden placeholder:text-muted focus-visible:outline-hidden"
        />
        {backfilling ? <Spinner className="h-3.5 w-3.5" /> : null}
      </div>
      <ul id="search-results" ref={listRef} role="listbox" aria-label="Results" className="max-h-[55dvh] overflow-y-auto py-1">
        {hits.map((hit, index) => {
          const isTitle = hit.kind === 'title'
          const parts = makeSnippet(isTitle ? (hit.title ?? '') : hit.text, [...hit.terms, ...queryTerms])
          return (
            <li
              key={hit.id}
              id={`search-hit-${index}`}
              data-index={index}
              role="option"
              aria-selected={index === selected}
              onMouseEnter={() => setSelected(index)}
              onClick={() => open_(hit)}
              className={cn('cursor-pointer border-l-2 px-4 py-2.5', index === selected ? 'border-fg bg-surface' : 'border-transparent hover:bg-surface/70')}
              data-testid="search-result"
            >
              <div className="flex items-center gap-2 text-xs text-muted">
                <MessageSquare className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate font-medium text-fg">{isTitle ? <Highlighted parts={parts} /> : titleOf(hit.chatId)}</span>
                {!isTitle ? (
                  <span className="shrink-0">
                    · {hit.sender === 'user' ? 'You' : shortModelName(hit.model)}{hit.timestamp ? ` · ${formatWhen(hit.timestamp)}` : ''}
                  </span>
                ) : <span className="shrink-0">· chat title</span>}
              </div>
              {!isTitle ? (
                <p className="mt-1 line-clamp-2 text-sm text-reading" data-testid="search-snippet">
                  {parts.length > 0 ? <Highlighted parts={parts} /> : <em className="text-muted">Attachment or reasoning match</em>}
                </p>
              ) : null}
            </li>
          )
        })}
        {debounced.trim().length >= 2 && hits.length === 0 ? (
          <li className="px-4 py-6 text-center text-sm text-muted">{ready ? 'No matches.' : 'Opening the search index…'}</li>
        ) : null}
        {debounced.trim().length < 2 ? (
          <li className="px-4 py-6 text-center text-sm text-muted">Type at least two characters.</li>
        ) : null}
      </ul>
      <div className="flex items-center gap-2 border-t border-border bg-surface px-4 py-2 font-mono text-[10.5px] text-muted">
        <Lock className="h-3 w-3 text-copper" strokeWidth={1.75} />
        <span className="flex-1">The search index is built and encrypted in this browser; it never leaves it.</span>
        <span data-testid="search-status">
          {backfilling ? `Indexing… ${seenChats} chat${seenChats === 1 ? '' : 's'} checked` : `${indexedChats} chat${indexedChats === 1 ? '' : 's'} indexed`}
        </span>
      </div>
    </Modal>
  )
}
