import { afterEach, describe, expect, it, vi } from 'vitest'

import { countsBy, hangingSummarizer } from './test-support'
import { applyContextTrimming, SUMMARIZE_DEADLINE_SECONDS, summarizeMessages } from './trimming'

// Past the deadline no summarizer attempt starts, the one in flight is cut off
// (its signal aborts), and the summarize path falls back to a hard trim.

const MESSAGES = [1, 2, 3, 4].map((i) => ({ id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `line ${i}` }))

// System prompt 2 tokens, every message 20.
const counts = () => countsBy((_model, texts) => [2, ...Array(texts.length - 1).fill(20)])

afterEach(() => {
  vi.useRealTimers()
})

describe('summarization deadline', () => {
  it('starts no attempt after the deadline', async () => {
    const call = hangingSummarizer()
    const budget = { llmCalls: 6, deadline: Date.now() - 1000 }
    const result = await summarizeMessages(MESSAGES, 'test-model', { budget }, { summarize: call })
    expect(result).toEqual([null, []])
    expect(call.calls).toEqual([])
    expect(budget.llmCalls).toBe(6)
  })

  it('cuts off the call in flight at the deadline', async () => {
    const call = hangingSummarizer()
    const budget = { llmCalls: 6, deadline: Date.now() + 200 }
    const started = Date.now()
    const result = await summarizeMessages(MESSAGES, 'test-model', { budget }, { summarize: call })
    expect(result).toEqual([null, []])
    expect(Date.now() - started).toBeLessThan(5000)
    // One attempt, abandoned (not retried), its call aborted.
    expect(call.calls).toHaveLength(1)
    expect(call.closed).toEqual([true])
  })

  it('falls back to a hard trim at the deadline', async () => {
    const call = hangingSummarizer()
    const started = Date.now()
    const result = await applyContextTrimming({
      model: 'test-model',
      systemPrompt: 'system',
      messageHistory: MESSAGES,
      userMessage: null,
      contextLimit: 30,
      strategy: 'summarize',
      summarizePercent: 50,
      summarizeDeadline: Date.now() + 200,
    }, { summarize: call, counter: counts() })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(call.calls).toHaveLength(1)
    expect(result.trimmed).toBe(true)
    expect(result.summary_failed).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.message_history).toEqual([MESSAGES[3]])
    expect(result.final_token_count).toBe(22)
  })

  it('applies the default deadline when the caller passes none', async () => {
    vi.useFakeTimers()
    const call = hangingSummarizer()
    let settled = false
    const pending = applyContextTrimming({
      model: 'test-model',
      systemPrompt: 'system',
      messageHistory: MESSAGES,
      userMessage: null,
      contextLimit: 30,
      strategy: 'summarize',
      summarizePercent: 50,
    }, { summarize: call, counter: counts() }).finally(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(call.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SUMMARIZE_DEADLINE_SECONDS * 1000 - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending
    expect(call.closed).toEqual([true])
    expect(result.summary_failed).toBe(true)
    expect(result.message_history).toEqual([MESSAGES[3]])
  })

  it('uses the injected clock for the deadline', async () => {
    const call = hangingSummarizer()
    let clock = 1_000_000
    // The injected clock says the deadline passed before the first attempt.
    const result = await applyContextTrimming({
      model: 'test-model',
      systemPrompt: 'system',
      messageHistory: MESSAGES,
      userMessage: null,
      contextLimit: 30,
      strategy: 'summarize',
      summarizePercent: 50,
      summarizeDeadline: clock - 1,
    }, { summarize: call, counter: counts(), now: () => clock })
    clock += 1
    expect(call.calls).toEqual([])
    expect(result.summary_failed).toBe(true)
    expect(result.message_history).toEqual([MESSAGES[3]])
  })
})
