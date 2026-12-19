import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ContextDetailsModal } from './context-details-modal'
import type { Message } from '@/lib/types'
import type { SendMessageContextStats } from '@/lib/api'

const msg = (id: string, sender: 'user' | 'assistant', extra: Partial<Message> = {}): Message => ({
  id, chatId: 'c1', content: `content of ${id}`, sender, timestamp: '2026-10-27T00:00:00Z', ...extra,
})

// A first reply plus two exchanges.
const messages = [
  msg('g', 'assistant', { model: 'zai-org/GLM-5.3' }),
  msg('u1', 'user'),
  msg('b1', 'assistant'),
  msg('u2', 'user'),
  msg('b2', 'assistant', { model: 'Qwen/Qwen3.6-27B-TEE' }),
]

// Snapshot of the last send (U2 → B2), taken before any summary existed.
const staleStats: SendMessageContextStats = {
  strategy: 'summarize',
  summary_used: false,
  summary_in_context: false,
  generated_summary: null,
  context_message_ids: ['g', 'u1', 'b1', 'u2'],
}

const renderModal = (props: Partial<React.ComponentProps<typeof ContextDetailsModal>> = {}) => render(
  <ContextDetailsModal
    isOpen
    mode="composition"
    onClose={() => {}}
    messages={messages}
    stripReasoningFromHistory={false}
    contextStats={staleStats}
    cachedSummary={{ text: 'the summary', message_ids: ['g', 'u1', 'b1'] }}
    summarizeStrategyActive
    {...props}
  />,
)

describe('ContextDetailsModal after Summarize now', () => {
  it('shows the composition the next message gets, not the stale snapshot', () => {
    renderModal()
    expect(screen.getByTestId('context-composition-count').textContent).toContain('Messages in context (2)')
    expect(screen.getByText('Summary (used from your next message)')).toBeTruthy()
    const coverage = screen.getByTestId('context-summary-coverage').textContent
    expect(coverage).toContain('Summarized 3 of 5 messages.')
    expect(coverage).toContain('stay word for word')
  })

  it('keeps the snapshot view when the summary is not on the Summarize strategy', () => {
    renderModal({ summarizeStrategyActive: false })
    // Snapshot ids + the reply that arrived after it: everything, no summary.
    expect(screen.getByTestId('context-composition-count').textContent).toContain('Messages in context (5)')
    expect(screen.getByText('Stored summary (not used in the last send)')).toBeTruthy()
  })

  it('leaves a send that already used the summary alone', () => {
    renderModal({
      contextStats: { ...staleStats, summary_used: true, summary_in_context: true, context_message_ids: ['u2'] },
    })
    expect(screen.getByText('Summary in context')).toBeTruthy()
    expect(screen.getByTestId('context-composition-count').textContent).toContain('Messages in context (2)')
    expect(screen.getByTestId('context-summary-coverage').textContent).toBe('Summarized 3 of 5 messages.')
  })
})

describe('ContextDetailsModal details', () => {
  it('labels you and the model that wrote each reply', () => {
    renderModal({ contextStats: undefined, cachedSummary: undefined })
    const labels = screen.getAllByTestId('context-entry').map((el) => el.querySelector('span')?.textContent)
    expect(labels).toEqual(['GLM-5.3', 'You', 'Assistant', 'You', 'Qwen3.6-27B'])
  })

  it('shows the token stats of the last send', () => {
    renderModal({
      contextStats: {
        ...staleStats,
        original_tokens: 48_000,
        final_tokens: 30_500,
        system_prompt_tokens: 420,
        context_limit: 32_000,
        model_context_limit: 131_072,
        context_max_tokens: 32_000,
      },
    })
    const stats = screen.getByTestId('context-token-stats')
    expect(within(stats).getByText('Tokens sent').nextSibling?.textContent).toBe((30_500).toLocaleString())
    expect(within(stats).getByText('Before trimming').nextSibling?.textContent).toBe((48_000).toLocaleString())
    expect(within(stats).getByText('System prompt').nextSibling?.textContent).toBe('420')
    expect(within(stats).getByText('Model context window').nextSibling?.textContent).toBe((131_072).toLocaleString())
    expect(within(stats).getByText('Max context tokens (your setting)')).toBeTruthy()
  })

  it('edits the summary through onEditSummary and closes the editor once saved', async () => {
    const onEditSummary = vi.fn(async () => true)
    renderModal({ onEditSummary })
    fireEvent.click(screen.getByTestId('summary-edit-button'))
    const textarea = screen.getByTestId('summary-edit-textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('the summary')
    expect((screen.getByTestId('summary-save-button') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(textarea, { target: { value: 'a better summary' } })
    fireEvent.click(screen.getByTestId('summary-save-button'))

    expect(onEditSummary).toHaveBeenCalledWith('a better summary')
    await waitFor(() => expect(screen.queryByTestId('summary-edit-textarea')).toBeNull())
  })

  it('offers Summarize now and switches to the diff view', () => {
    const onSummarizeNow = vi.fn()
    renderModal({ onSummarizeNow })
    fireEvent.click(screen.getByTestId('context-modal-summarize-now'))
    expect(onSummarizeNow).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('context-mode-diff'))
    expect(screen.getByTestId('context-diff-before')).toBeTruthy()
    expect(within(screen.getByTestId('context-diff-after')).getByText('After (context for your next message)')).toBeTruthy()
  })
})
