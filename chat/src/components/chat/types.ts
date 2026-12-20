import type { ContinueMode } from '@/lib/stores/streamingHandler'

/**
 * Message actions the conversation views (list, flow, tree) call. The chat
 * interface implements them on top of lib/stores/messageOperations so every
 * view behaves the same.
 */
export interface ConversationActions {
  /** Regenerate: a sibling reply for an assistant message, a new reply under a user message. */
  onReroll: (messageId: string) => void | Promise<void>
  /** Extend an assistant message in place (only when it has no replies). */
  onContinue: (messageId: string, mode?: ContinueMode) => void | Promise<void>
  /** Delete one message (the interface asks about what follows). */
  onDelete: (messageId: string) => void | Promise<void>
  /** Delete the older / newer / all other branches beside a message. */
  onDeleteSiblings: (messageId: string, direction: 'left' | 'right' | 'all') => void | Promise<void>
  /** Make this message's branch the active one. */
  onSwitchBranch: (messageId: string) => void | Promise<void>
  /** Open the "all versions at this point" modal. */
  onViewHistory: (messageId: string) => void
  /** Start a new chat holding the path up to and including this message (none in an incognito chat). */
  onFork?: (messageId: string) => void | Promise<void>
  /** Edit a message (opens the editor). */
  onEdit?: (messageId: string) => void
  /** Share the branch up to this message as a private link. */
  onShare?: (messageId: string) => void
}
