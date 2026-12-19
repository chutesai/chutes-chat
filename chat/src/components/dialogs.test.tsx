/**
 * Toasts and dialogs keep long unbroken text (a deposit address, a URL) inside their box.
 */

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { DialogProvider, useDialogs } from './dialogs'

afterEach(() => cleanup())

const LONG = `send tao to 5${'F'.repeat(60)}`

function Probe({ onReady }: { onReady: (api: ReturnType<typeof useDialogs>) => void }) {
  onReady(useDialogs())
  return null
}

describe('dialogs', () => {
  it('wraps a long unbroken token in a toast', () => {
    let dialogs!: ReturnType<typeof useDialogs>
    render(<DialogProvider><Probe onReady={(api) => { dialogs = api }} /></DialogProvider>)
    act(() => dialogs.showAlert(LONG, { type: 'error' }))
    const toast = screen.getByRole('alert')
    expect(toast).toHaveTextContent(LONG)
    expect(screen.getByText(LONG).closest('.wrap-anywhere')).not.toBeNull()
  })

  it('wraps a long unbroken token in a dialog', () => {
    let dialogs!: ReturnType<typeof useDialogs>
    render(<DialogProvider><Probe onReady={(api) => { dialogs = api }} /></DialogProvider>)
    act(() => { void dialogs.showConfirm(LONG) })
    expect(screen.getByText(LONG)).toHaveClass('wrap-anywhere')
  })
})
