import { useSyncExternalStore } from 'react'
import * as api from '@/lib/api'

const REFRESH_INTERVAL = 60_000

type UtilizationMap = Map<string, number>

let utilData: UtilizationMap = new Map()
let listeners = new Set<() => void>()
let intervalId: ReturnType<typeof setInterval> | null = null
let subscriberCount = 0
let fetchInFlight = false

function emitChange() {
  listeners.forEach(l => l())
}

async function fetchUtilization() {
  if (fetchInFlight) return
  fetchInFlight = true
  try {
    const data = await api.getModelUtilization()
    const next: UtilizationMap = new Map()
    for (const [name, util] of Object.entries(data)) {
      next.set(name, util)
    }
    utilData = next
    emitChange()
  } catch {
    // keep stale data on failure
  } finally {
    fetchInFlight = false
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  subscriberCount++
  if (subscriberCount === 1) {
    fetchUtilization()
    intervalId = setInterval(fetchUtilization, REFRESH_INTERVAL)
  }
  return () => {
    listeners.delete(listener)
    subscriberCount--
    if (subscriberCount === 0 && intervalId) {
      clearInterval(intervalId)
      intervalId = null
    }
  }
}

function subscribeDisabled() {
  return () => {}
}

function getSnapshot(): UtilizationMap {
  return utilData
}

export function useModelUtilization(enabled = true): UtilizationMap {
  return useSyncExternalStore(enabled ? subscribe : subscribeDisabled, getSnapshot, getSnapshot)
}

export function getUtilizationClass(util: number): string {
  if (util >= 0.8) return 'text-danger'
  if (util >= 0.5) return 'text-warning'
  return 'text-muted'
}
