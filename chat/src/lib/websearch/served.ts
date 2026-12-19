/**
 * The last web search VM verdict in this tab and the chat whose search reached it, for the verification drawer: the
 * VM the last search went to, or the last verification that refused one. In memory only; sign-out forgets it.
 */

import { auth } from '../auth'
import type { SearchVerdict } from '../e2e/attest-types'

export interface NotedSearchVerdict {
  verdict: SearchVerdict
  /** The chat whose search the verdict was reached for (null outside a chat). */
  chatId: string | null
}

let last: NotedSearchVerdict | null = null
let version = 0
const listeners = new Set<() => void>()

function changed(): void {
  version += 1
  for (const listener of listeners) listener()
}

/** Changes on every recorded verdict (useSyncExternalStore's snapshot). */
export function searchVerdictVersion(): number {
  return version
}

export function lastSearchVerdict(): NotedSearchVerdict | null {
  return last
}

export function onSearchVerdict(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Record a verdict the search was decided on: a VM it went to, or one that did not verify. */
export function noteSearchVerdict(verdict: SearchVerdict, chatId: string | null = null): void {
  last = { verdict, chatId }
  changed()
}

/** Forget the last verdict (sign-out, tests). */
export function resetSearchVerdict(): void {
  last = null
  changed()
}

auth.onAuthCleared(resetSearchVerdict)
