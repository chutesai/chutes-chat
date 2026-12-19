import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearAppCaches } from './sw-caches'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('clearAppCaches', () => {
  it("deletes every chutes-chat-* cache and nothing else", async () => {
    const names = ['chutes-chat-shell-abc', 'chutes-chat-static-v1', 'someone-else']
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { keys: vi.fn(async () => names), delete: del })
    await clearAppCaches()
    expect(del).toHaveBeenCalledTimes(2)
    expect(del).toHaveBeenCalledWith('chutes-chat-shell-abc')
    expect(del).toHaveBeenCalledWith('chutes-chat-static-v1')
  })

  it('never throws when Cache Storage is missing or failing', async () => {
    vi.stubGlobal('caches', undefined)
    await expect(clearAppCaches()).resolves.toBeUndefined()
    vi.stubGlobal('caches', { keys: vi.fn(async () => { throw new Error('denied') }), delete: vi.fn() })
    await expect(clearAppCaches()).resolves.toBeUndefined()
  })
})
