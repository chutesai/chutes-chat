/**
 * The verdict the last end-to-end encrypted call in this tab was served under, per chute: the composer's status
 * line and the verification drawer read it. In memory only; sign-out forgets it.
 */

import { auth } from '../auth'
import type { InstanceVerdict } from './attest-types'

const lastServed = new Map<string, InstanceVerdict>()
const listeners = new Set<() => void>()
let version = 0

/** Changes on every served verdict (useSyncExternalStore's snapshot). */
export function servedVersion(): number {
  return version
}

export function lastServedVerdict(chuteId: string): InstanceVerdict | null {
  return lastServed.get(chuteId) ?? null
}

export function onServedVerdict(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function served(verdict: InstanceVerdict): void {
  lastServed.set(verdict.chuteId, verdict)
  version += 1
  for (const listener of listeners) listener()
}

auth.onAuthCleared(() => {
  lastServed.clear()
  version += 1
  for (const listener of listeners) listener()
})
