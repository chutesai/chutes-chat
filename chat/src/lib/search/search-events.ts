/**
 * Deletions the search index must hear about (a node leaving the graph on a
 * chat switch is not a deletion, so the index can't infer them). Message
 * operations emit; the search controller listens. No heavy imports here.
 */

type Listener =
  | { kind: 'messages'; fn: (chatId: string, messageIds: string[]) => void }
  | { kind: 'chat'; fn: (chatId: string) => void }

const listeners = new Set<Listener>()

export function emitMessagesDeleted(chatId: string, messageIds: Iterable<string>): void {
  const ids = [...messageIds]
  if (ids.length === 0) return
  for (const l of listeners) if (l.kind === 'messages') l.fn(chatId, ids)
}

export function emitChatDeleted(chatId: string): void {
  for (const l of listeners) if (l.kind === 'chat') l.fn(chatId)
}

export function onMessagesDeleted(fn: (chatId: string, messageIds: string[]) => void): () => void {
  const listener: Listener = { kind: 'messages', fn }
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function onChatDeleted(fn: (chatId: string) => void): () => void {
  const listener: Listener = { kind: 'chat', fn }
  listeners.add(listener)
  return () => listeners.delete(listener)
}
