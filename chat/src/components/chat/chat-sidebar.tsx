import React from 'react'
import { Link } from '@/lib/nav'
import { Copy, Images, LogOut, MoreHorizontal, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import type { Chat, ThemeMode } from '@/lib/types'
import { chatDisplayTitle, isMeaningfulChatPreview, useChatListStore } from '@/lib/stores/chatListStore'
import { IconButton, SmallButton, Spinner, cn, menuItemClass, menuPanelClass } from '../ui'
import { Wordmark } from '../brand'
import { ThemeToggle } from '../theme-toggle'

export interface ChatSidebarProps {
  activeChatId: string | null
  userLabel: string
  onNewChat: () => void
  onOpenChat: (chatId: string) => void
  onRenameChat: (chatId: string) => void
  onDuplicateChat: (chatId: string) => void
  onDeleteChat: (chatId: string) => void
  onLoadMore: () => void
  onSignOut: () => void
  /** Open the chat search (Ctrl/Cmd+K). */
  onSearch?: () => void
  /** Small screens: the sidebar is an overlay with a close button. */
  onClose?: () => void
  /** The sun/moon toggle picked a theme (saved with the Appearance settings). */
  onThemeChange?: (mode: ThemeMode) => void
  /** Chats with a video that is still being made or waits to be saved. */
  videoChats?: ReadonlyMap<string, 'ready' | 'coming'>
}

type Group = { label: string; chats: Chat[] }

function activityTime(chat: Chat): number {
  const raw = chat.last_activity || chat.updated_at || chat.created_at
  const t = raw ? new Date(raw).getTime() : NaN
  return Number.isNaN(t) ? 0 : t
}

/** Today / Yesterday / Previous 7 days / Previous 30 days / Older, keeping the list order. */
export function groupChatsByActivity(chats: Chat[], now = Date.now()): Group[] {
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const today = startOfToday.getTime()
  const day = 24 * 60 * 60 * 1000
  const buckets: Array<[string, (t: number) => boolean]> = [
    ['Today', (t) => t >= today],
    ['Yesterday', (t) => t >= today - day],
    ['Previous 7 days', (t) => t >= today - 7 * day],
    ['Previous 30 days', (t) => t >= today - 30 * day],
    ['Older', () => true],
  ]
  const groups: Group[] = buckets.map(([label]) => ({ label, chats: [] }))
  for (const chat of chats) {
    const t = activityTime(chat)
    const index = buckets.findIndex(([, test]) => test(t))
    groups[index].chats.push(chat)
  }
  return groups.filter((g) => g.chats.length > 0)
}

function ChatRow({ chat, active, video, onOpen, onRename, onDuplicate, onDelete }: {
  chat: Chat
  active: boolean
  /** A video of this chat is being made, or waits to be saved in it. */
  video?: 'ready' | 'coming'
  onOpen: () => void
  onRename: () => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const preview = isMeaningfulChatPreview(chat.lastMessage) ? chat.lastMessage : null
  return (
    <li className="group/row relative">
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'flex w-full flex-col border-l-2 py-2 pl-3 pr-8 text-left transition-colors',
          active ? 'border-fg bg-surface text-fg' : 'border-transparent text-fg hover:bg-surface/70',
        )}
      >
        <span className={cn('truncate text-sm', active && 'font-medium')}>{chatDisplayTitle(chat)}</span>
        {video ? <span className="mt-0.5 truncate text-xs text-copper" data-testid="chat-video">{video === 'ready' ? 'Video ready' : 'Video to come'}</span>
          : preview ? <span className="mt-0.5 truncate text-xs text-muted">{preview}</span> : null}
      </button>
      <div className="absolute right-1 top-2">
        <IconButton
          label={`Actions for ${chatDisplayTitle(chat)}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          className={cn('h-7 w-7', !menuOpen && 'sm:opacity-0 sm:group-hover/row:opacity-100 sm:focus:opacity-100')}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
        {menuOpen ? (
          <div role="menu" className={cn('absolute right-0 z-30 mt-1 w-40', menuPanelClass)} onMouseLeave={() => setMenuOpen(false)}>
            {[
              { label: 'Rename', icon: Pencil, run: onRename },
              { label: 'Duplicate', icon: Copy, run: onDuplicate },
              { label: 'Delete', icon: Trash2, run: onDelete, danger: true },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  item.run()
                }}
                className={cn(menuItemClass, item.danger ? 'text-danger' : 'text-fg')}
              >
                <item.icon className="h-4 w-4" strokeWidth={1.75} /> {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  )
}

/** The chat list: new chat, decrypted titles and previews grouped by recency, rename/duplicate/delete. */
export function ChatSidebar({
  activeChatId,
  userLabel,
  onNewChat,
  onOpenChat,
  onRenameChat,
  onDuplicateChat,
  onDeleteChat,
  onLoadMore,
  onSignOut,
  onSearch,
  onClose,
  onThemeChange,
  videoChats,
}: ChatSidebarProps) {
  const chats = useChatListStore((s) => s.chats)
  const isLoading = useChatListStore((s) => s.isLoading)
  const isLoadingMore = useChatListStore((s) => s.isLoadingMore)
  const hasMore = useChatListStore((s) => s.hasMore)
  const error = useChatListStore((s) => s.error)
  const groups = React.useMemo(() => groupChatsByActivity(chats), [chats])

  return (
    <aside className="flex h-full w-72 flex-col border-r border-border bg-bg" aria-label="Chats">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
        <Wordmark className="text-[19px]" />
        <div className="flex-1" />
        <ThemeToggle onChange={onThemeChange} />
        {onClose ? (
          <IconButton label="Close sidebar" className="md:hidden" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        ) : null}
      </div>
      <div className="space-y-1 px-3 pb-2 pt-3">
        <SmallButton variant="primary" className="h-9 w-full" onClick={onNewChat}>
          <Plus className="h-4 w-4" /> New chat
        </SmallButton>
        {onSearch ? (
          <button
            type="button"
            onClick={onSearch}
            className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm text-reading hover:bg-surface hover:text-fg"
          >
            <Search className="h-4 w-4" strokeWidth={1.75} />
            <span className="flex-1">Search chats</span>
            <kbd className="border border-border px-1 font-mono text-[10px] text-muted">Ctrl K</kbd>
          </button>
        ) : null}
        <Link
          href="/library/"
          className="flex w-full items-center gap-2 px-2 py-1.5 text-sm text-reading hover:bg-surface hover:text-fg"
        >
          <Images className="h-4 w-4" strokeWidth={1.75} /> Library
        </Link>
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto pb-3 pr-2">
        {isLoading && chats.length === 0 ? (
          <div className="flex justify-center py-6"><Spinner /></div>
        ) : null}
        {error ? <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p> : null}
        {!isLoading && !error && chats.length === 0 ? (
          <p className="px-4 py-2 text-sm text-muted">No chats yet.</p>
        ) : null}
        {groups.map((group) => (
          <section key={group.label} className="mb-3">
            <h3 className="eyebrow px-4 pb-1.5 pt-3">{group.label}</h3>
            <ul>
              {group.chats.map((chat) => (
                <ChatRow
                  key={chat.id}
                  chat={chat}
                  active={chat.id === activeChatId}
                  video={videoChats?.get(chat.id)}
                  onOpen={() => onOpenChat(chat.id)}
                  onRename={() => onRenameChat(chat.id)}
                  onDuplicate={() => onDuplicateChat(chat.id)}
                  onDelete={() => onDeleteChat(chat.id)}
                />
              ))}
            </ul>
          </section>
        ))}
        {hasMore && chats.length > 0 ? (
          <div className="px-3 pt-1">
            <SmallButton variant="secondary" className="w-full" disabled={isLoadingMore} onClick={onLoadMore}>
              {isLoadingMore ? 'Loading…' : 'Load more'}
            </SmallButton>
          </div>
        ) : null}
      </nav>
      <div className="flex items-center justify-between gap-2 border-t border-border py-2 pl-4 pr-2">
        <span className="mono-meta truncate" title={userLabel}>{userLabel}</span>
        <IconButton label="Sign out" onClick={onSignOut}>
          <LogOut className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
      </div>
    </aside>
  )
}
