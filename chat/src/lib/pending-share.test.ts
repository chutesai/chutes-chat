import { afterEach, describe, expect, it, vi } from 'vitest'
import { auth } from './auth'
import { clearPendingShare, peekPendingShare, PENDING_SHARE_TTL_MS, rememberPendingShare } from './pending-share'

afterEach(() => vi.useRealTimers())

describe('pending share copy', () => {
  it('keeps the share id and key in this tab only (sessionStorage), never localStorage', () => {
    rememberPendingShare('share-1', 'KEY_abc')
    expect(peekPendingShare()).toMatchObject({ shareId: 'share-1', key: 'KEY_abc' })
    expect(peekPendingShare('share-1')?.key).toBe('KEY_abc')
    expect(peekPendingShare('share-2')).toBeNull()
    expect(JSON.stringify({ ...localStorage })).not.toContain('KEY_abc')
    clearPendingShare()
    expect(peekPendingShare()).toBeNull()
  })

  it('expires after 30 minutes', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    rememberPendingShare('share-1', 'KEY')
    vi.setSystemTime(new Date(Date.now() + PENDING_SHARE_TTL_MS + 1))
    expect(peekPendingShare()).toBeNull()
    expect(sessionStorage.getItem('chutes_chat_pending_share')).toBeNull()
  })

  it('drops malformed entries', () => {
    sessionStorage.setItem('chutes_chat_pending_share', '{"shareId": 3}')
    expect(peekPendingShare()).toBeNull()
    expect(sessionStorage.getItem('chutes_chat_pending_share')).toBeNull()
  })

  it('is cleared on sign-out', () => {
    rememberPendingShare('share-1', 'KEY')
    auth.clearAuth()
    expect(peekPendingShare()).toBeNull()
  })
})
