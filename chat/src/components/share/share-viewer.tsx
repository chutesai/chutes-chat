import React from 'react'
import { Link } from '@/lib/nav'
import { useRouter } from '@/lib/nav'
import { Check, Copy, Download, Lock } from 'lucide-react'
import * as api from '@/lib/api'
import { routeForStatus } from '@/lib/encryption-bootstrap'
import { FileSourceContext, type FileSource } from '@/lib/hooks/useDecryptedFile'
import { clearPendingShare, peekPendingShare, rememberPendingShare } from '@/lib/pending-share'
import {
  decryptSnapshot,
  importShareKey,
  MissingShareKeyError,
  readShareKeyFromHash,
  ShareKeyError,
} from '@/lib/share-crypto'
import { SharedFileStore } from '@/lib/share-files'
import { importSharedChat, type ImportProgress } from '@/lib/share-import'
import { parseShareSnapshot, snapshotMessages, type ShareSnapshot } from '@/lib/share-snapshot'
import type { Message } from '@/lib/types'
import {
  buildGraphFromMessages,
  findLeaf,
  findNewestRootLeaf,
  getActivePath,
  getSiblingIds,
  type MessageNode,
} from '@/lib/utils/messageGraph'
import { extractThinkingContentCached } from '@/lib/utils/thinkingContent'
import { shortModelName } from '@/lib/chutes-pricing'
import { useEncryption, type ProviderStatus } from '../encryption-provider'
import { BranchNavigator, type BranchNavigation } from '../chat/branch-navigator'
import { ChatMarkdown } from '../chat/markdown'
import { MessageExtrasView } from '../chat/message-extras'
import { Wordmark } from '../brand'
import { ThemeToggle } from '../theme-toggle'
import { ThinkingPanel } from '../chat/thinking-panel'
import { IconButton, SmallButton, Spinner, cn } from '../ui'

type Phase =
  | { kind: 'loading' }
  | { kind: 'no-key' }
  | { kind: 'wrong-key'; message: string }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; snapshot: ShareSnapshot; files: SharedFileStore; key: string }

function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function Shell({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <div className="flex min-h-screen flex-col bg-bg">
      <header className="flex h-14 items-center gap-3 border-b border-border px-4 sm:px-6">
        <Link href="/" className="shrink-0" aria-label="Chutes Chat">
          <Wordmark className="text-[19px]" />
        </Link>
        {title ? <span className="min-w-0 truncate border-l border-border pl-3 text-sm text-muted">{title}</span> : null}
        <span className="flex-1" />
        <span className="hidden items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted sm:flex">
          <Lock className="h-3 w-3 text-copper" strokeWidth={1.75} aria-hidden="true" /> Encrypted share
        </span>
        <ThemeToggle />
      </header>
      <main className="flex-1">{children}</main>
    </div>
  )
}

function StateMessage({ title, children, testState }: { title: string; children?: React.ReactNode; testState: string }) {
  return (
    <Shell>
      <div className="mx-auto max-w-md px-4 py-20" data-testid="share-state" data-state={testState}>
        <p className="eyebrow">Shared chat</p>
        <h1 className="mt-2 text-2xl font-medium tracking-[-0.02em] text-fg">{title}</h1>
        {children ? <div className="mt-3 space-y-3 text-sm leading-relaxed text-reading">{children}</div> : null}
      </div>
    </Shell>
  )
}

function SharedMessageRow({ message, nav, label }: { message: Message; nav: BranchNavigation; label: string }) {
  const [copied, setCopied] = React.useState(false)
  const isUser = message.sender === 'user'
  const { thinkingContent, cleanContent } = extractThinkingContentCached(message.content || '')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cleanContent || message.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard unavailable
    }
  }
  return (
    <div className="group/msg px-4 py-4" data-message-id={message.id} data-sender={message.sender} data-testid="shared-message">
      <div className="mb-1.5 flex min-h-8 items-center gap-2">
        <span className={cn('font-mono text-[11px] font-medium uppercase tracking-[0.08em]', isUser ? 'text-muted' : 'text-copper')} title={isUser ? undefined : message.model}>
          {label}
        </span>
        <BranchNavigator nav={nav} />
        <div className="flex-1" />
        <IconButton label="Copy message" className="opacity-100 sm:opacity-0 sm:group-hover/msg:opacity-100" onClick={() => void copy()}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </IconButton>
      </div>
      <div className={cn(isUser ? 'border-l-2 border-border bg-surface px-4 py-3 text-fg' : 'text-reading')}>
        <MessageExtrasView extras={message} position="before" />
        {thinkingContent ? <ThinkingPanel thinking={thinkingContent} /> : null}
        {cleanContent ? <ChatMarkdown content={cleanContent} /> : null}
        <MessageExtrasView extras={message} position="after" />
      </div>
    </div>
  )
}

/** The read-only conversation: the active branch, with version navigation where the snapshot has branches. */
function SharedConversation({ snapshot }: { snapshot: ShareSnapshot }) {
  const messages = React.useMemo(() => snapshotMessages(snapshot), [snapshot])
  const nodes = React.useMemo<Map<string, MessageNode>>(() => buildGraphFromMessages(messages).nodes, [messages])
  const [leaf, setLeaf] = React.useState<string | null>(() => (
    snapshot.active_leaf && nodes.has(snapshot.active_leaf) ? findLeaf(nodes, snapshot.active_leaf) : findNewestRootLeaf(nodes)
  ))
  const path = React.useMemo(() => getActivePath(nodes, leaf), [nodes, leaf])

  if (path.length === 0) return <p className="px-4 py-10 text-center text-sm text-muted">This shared chat has no messages.</p>
  return (
    <div className="divide-y divide-border/60" data-testid="shared-conversation">
      {path.map((id) => {
        const node = nodes.get(id)!
        const siblings = getSiblingIds(nodes, id)
        const index = siblings.indexOf(id)
        const nav: BranchNavigation = {
          siblings: [],
          index,
          total: siblings.length,
          disabled: false,
          go: (delta) => {
            const target = siblings[index + delta]
            if (target) setLeaf(findLeaf(nodes, target))
          },
        }
        const model = node.message.model
        const label = node.message.sender === 'user' ? 'User' : (model && snapshot.models[model]) || shortModelName(model)
        return <SharedMessageRow key={id} message={node.message} nav={nav} label={label} />
      })}
    </div>
  )
}

/**
 * `/s/[id]`: a shared chat, decrypted in this browser with the key from the
 * link's fragment. The fragment is removed from the address bar and history
 * as soon as it's read; the key stays in memory. Viewing needs no account;
 * "Continue in your account" copies the chat into the viewer's own (signing
 * in first if needed).
 */
export function ShareViewer({ shareId }: { shareId: string }) {
  const router = useRouter()
  const { status, user, activate } = useEncryption()
  const [phase, setPhase] = React.useState<Phase>({ kind: 'loading' })
  const [attempt, setAttempt] = React.useState(0)
  const [importing, setImporting] = React.useState<ImportProgress | 'starting' | null>(null)
  const [importError, setImportError] = React.useState<string | null>(null)
  // The key, read once from the fragment (or the pending copy) and kept in memory only.
  const keyRef = React.useRef<{ encoded: string | null; autoImport: boolean } | null>(null)

  React.useEffect(() => {
    if (keyRef.current === null) {
      const fromHash = readShareKeyFromHash(window.location.hash)
      const pending = fromHash ? null : peekPendingShare(shareId)
      keyRef.current = { encoded: fromHash ?? pending?.key ?? null, autoImport: Boolean(pending) }
      // Taken into memory: the home page must not keep sending the user
      // back here (say the link was revoked in the meantime).
      if (pending) clearPendingShare()
    }
    // Strip the fragment (the key) from the address bar and this history
    // entry at once, whatever happens next. A fresh (null) state: the old
    // entry's state object is the page's, and could carry the URL along.
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
    const encoded = keyRef.current.encoded
    if (!encoded) {
      setPhase({ kind: 'no-key' })
      return
    }
    let cancelled = false
    let store: SharedFileStore | null = null
    const controller = new AbortController()
    setPhase({ kind: 'loading' })
    void (async () => {
      try {
        const shareKey = await importShareKey(encoded)
        const encrypted = await api.getPublicShare(shareId, controller.signal)
        const snapshot = parseShareSnapshot(await decryptSnapshot(encrypted, shareKey.key))
        if (cancelled) return
        store = new SharedFileStore(shareId, shareKey.key, snapshot.files)
        setPhase({ kind: 'ready', snapshot, files: store, key: encoded })
      } catch (err) {
        if (cancelled) return
        if (err instanceof MissingShareKeyError) setPhase({ kind: 'wrong-key', message: 'The key in this link is damaged.' })
        else if (err instanceof ShareKeyError) setPhase({ kind: 'wrong-key', message: err.message })
        else if (err instanceof api.ShareUnavailableError) setPhase({ kind: 'unavailable' })
        else setPhase({ kind: 'error', message: err instanceof Error ? err.message : 'Failed to load the shared chat.' })
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
      store?.dispose()
    }
  }, [shareId, attempt])

  // The link opened again in this tab (only the fragment changes, so the
  // page doesn't reload): read the key again and refetch.
  React.useEffect(() => {
    const onHashChange = () => {
      const encoded = readShareKeyFromHash(window.location.hash)
      if (!encoded) return
      keyRef.current = { encoded, autoImport: false }
      setAttempt((n) => n + 1)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const fileSource = React.useMemo<FileSource | null>(() => (
    phase.kind === 'ready' ? { peek: (id) => phase.files.peek(id), get: (id) => phase.files.get(id) } : null
  ), [phase])

  const startImport = React.useCallback(async () => {
    if (phase.kind !== 'ready' || importing) return
    if (status === 'loading') return
    let current: ProviderStatus = status
    if (current === 'standby') {
      // This page keeps the data key out of memory until now.
      setImporting('starting')
      current = await activate()
      setImporting(null)
    }
    if (current !== 'ready' || !user) {
      // Sign in (and set up or unlock the PIN) first; the key waits in
      // this tab's sessionStorage, never in a URL.
      rememberPendingShare(shareId, phase.key)
      router.push(routeForStatus(current === 'error' || current === 'loading' ? 'signed_out' : current))
      return
    }
    clearPendingShare()
    setImportError(null)
    setImporting('starting')
    try {
      const { chatId } = await importSharedChat({
        snapshot: phase.snapshot,
        files: phase.files,
        creds: { userId: user.id },
        onProgress: setImporting,
      })
      router.push(`/?c=${encodeURIComponent(chatId)}`)
    } catch (err) {
      setImporting(null)
      setImportError(err instanceof Error ? err.message : 'Copying the chat failed.')
    }
  }, [phase, importing, status, user, shareId, router, activate])

  // Back from sign-in with a pending copy: carry on.
  React.useEffect(() => {
    if (phase.kind !== 'ready' || !keyRef.current?.autoImport || (status !== 'ready' && status !== 'standby')) return
    keyRef.current.autoImport = false
    void startImport()
  }, [phase, status, startImport])

  if (phase.kind === 'loading') {
    return (
      <Shell>
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted" data-testid="share-state" data-state="loading">
          <Spinner /> Decrypting the shared chat…
        </div>
      </Shell>
    )
  }
  if (phase.kind === 'no-key') {
    return (
      <StateMessage title="This link is incomplete" testState="no-key">
        <p>A shared chat link ends with a key after a “#”. Ask the person who shared it for the full link.</p>
      </StateMessage>
    )
  }
  if (phase.kind === 'wrong-key') {
    return (
      <StateMessage title="This link can’t be opened" testState="wrong-key">
        <p>{phase.message} Check that the whole link was copied, or ask for it again.</p>
      </StateMessage>
    )
  }
  if (phase.kind === 'unavailable') {
    return (
      <StateMessage title="This shared chat isn’t available" testState="unavailable">
        <p>The link was revoked, has expired, or never existed.</p>
        <p><Link href="/" className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent">Go to Chutes Chat</Link></p>
      </StateMessage>
    )
  }
  if (phase.kind === 'error') {
    return (
      <StateMessage title="Couldn’t load the shared chat" testState="error">
        <p>{phase.message}</p>
        <SmallButton onClick={() => setAttempt((n) => n + 1)}>Try again</SmallButton>
      </StateMessage>
    )
  }

  const { snapshot } = phase
  const shared = formatDate(snapshot.created_at)
  const progress = importing && importing !== 'starting'
    ? importing.stage === 'files'
      ? `Copying files ${importing.done}/${importing.total}…`
      : `Copying messages ${importing.done}/${importing.total}…`
    : importing ? 'Starting…' : null

  return (
    <FileSourceContext.Provider value={fileSource}>
      <Shell title={snapshot.title ?? undefined}>
        <div className="mx-auto w-full max-w-3xl pb-16">
          <div className="border-b border-border px-4 pb-6 pt-10" data-testid="share-header">
            <p className="eyebrow">Shared chat</p>
            <h1 className="mt-2 text-[28px] font-medium leading-tight tracking-[-0.025em] text-fg">{snapshot.title || 'Shared chat'}</h1>
            <p className="mt-2 text-xs leading-relaxed text-muted">
              {snapshot.scope === 'tree' ? 'Whole chat, every branch' : 'One branch'}
              {shared ? ` · shared ${shared}` : ''}
              {' · '}end-to-end encrypted: the key is in the link, and the server can’t read this chat.
            </p>
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <SmallButton variant="primary" onClick={() => void startImport()} disabled={Boolean(importing) || status === 'loading'}>
                {importing ? <Spinner className="h-3.5 w-3.5" /> : <Download className="h-4 w-4" />}
                {importing ? progress : 'Continue in your account'}
              </SmallButton>
              {status !== 'ready' && status !== 'standby' ? (
                <span className="text-xs text-muted">Sign in to copy it into your chats and keep talking.</span>
              ) : null}
            </div>
            {importError ? <p role="alert" className="mt-2 text-sm text-danger">{importError}</p> : null}
          </div>
          <SharedConversation key={attempt} snapshot={snapshot} />
        </div>
      </Shell>
    </FileSourceContext.Provider>
  )
}
