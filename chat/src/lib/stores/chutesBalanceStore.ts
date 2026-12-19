import { create } from 'zustand'
import * as api from '@/lib/api'
import type { ChutesBalance } from '@/lib/api'

/**
 * The user's Chutes balance (every model call is billed to it), shared by
 * the model picker, the header and the composer notice. Fetched
 * on demand, reused for a minute, refreshed after each billed reply.
 */
const STALE_MS = 60_000

interface ChutesBalanceState {
  balance: ChutesBalance | null
  fetchedAt: number
  loading: boolean
  /** Fetch unless a fresh value exists (or `force`). */
  refresh: (force?: boolean) => Promise<void>
  reset: () => void
}

export const useChutesBalanceStore = create<ChutesBalanceState>((set, get) => ({
  balance: null,
  fetchedAt: 0,
  loading: false,
  refresh: async (force = false) => {
    const { loading, fetchedAt } = get()
    if (loading || (!force && Date.now() - fetchedAt < STALE_MS)) return
    set({ loading: true })
    try {
      const balance = await api.getChutesBalance()
      set({ balance, fetchedAt: Date.now() })
    } catch {
      set({ fetchedAt: Date.now() })
    } finally {
      set({ loading: false })
    }
  },
  reset: () => set({ balance: null, fetchedAt: 0, loading: false }),
}))
