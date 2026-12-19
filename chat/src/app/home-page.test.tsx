import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const replace = vi.fn()
vi.mock('@/lib/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/nav')>()),
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
}))
vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ status: 'ready', user: { id: 'u1' }, message: null, refresh: vi.fn() }),
}))
vi.mock('@/components/chat/chat-app', () => ({ ChatApp: () => <div>chat app</div> }))

import { rememberPendingShare } from '@/lib/pending-share'
import HomePage from './page'

afterEach(() => {
  cleanup()
  replace.mockReset()
})

describe('HomePage', () => {
  it('opens the chat app', () => {
    render(<HomePage />)
    expect(screen.getByText('chat app')).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it('sends a user back to the share they were copying once they are signed in and unlocked', () => {
    rememberPendingShare('share-abc', 'KEY')
    render(<HomePage />)
    expect(screen.getByText('Opening the shared chat…')).toBeInTheDocument()
    expect(replace).toHaveBeenCalledWith('/s/share-abc')
    expect(screen.queryByText('chat app')).toBeNull()
  })
})
