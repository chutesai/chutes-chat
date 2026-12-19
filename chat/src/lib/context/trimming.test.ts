import { describe, expect, it } from 'vitest'

import {
  countsAlways,
  countsBy,
  countsSequence,
  BillingRefusal,
  isBillingRefusal,
  summarizer,
  summaryJson,
  unexpectedSummarizer,
  userPrompt,
  systemPromptOf,
  wordCount,
} from './test-support'
import type { TokenCounter } from './tokens'
import { applyContextTrimming, SUMMARIZE_DEADLINE_SECONDS, type ApplyContextTrimmingOptions, type SummarizerDeps } from './trimming'
import type { Entry, SummaryCall } from './types'

// Token counts come from TokenCounter stubs, summaries from SummaryCall stubs.

function trim(
  options: Partial<ApplyContextTrimmingOptions> & { messageHistory: unknown; contextLimit: number | null },
  deps: { counter?: TokenCounter; summarize?: SummaryCall } & Partial<SummarizerDeps> = {},
) {
  return applyContextTrimming(
    { model: 'test-model', systemPrompt: 'system', userMessage: null, ...options },
    { summarize: unexpectedSummarizer, ...deps },
  )
}

const ok = (text = 'summary text') => summarizer(() => summaryJson(text))

const history4 = (): Entry[] => [
  { id: 'm1', role: 'user', content: 'one' },
  { id: 'm2', role: 'assistant', content: 'two' },
  { id: 'm3', role: 'user', content: 'three' },
  { id: 'm4', role: 'assistant', content: 'four' },
]

describe('remove_oldest', () => {
  it('trims to fit', async () => {
    const history = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 10, strategy: 'remove_oldest' },
      { counter: countsAlways([2, 5, 5, 5, 3]) },
    )
    expect(result.trimmed).toBe(true)
    expect(result.final_token_count).toBe(10)
    expect(result.message_history).toEqual([{ role: 'user', content: 'three' }])
  })

  it('trims a percent of the oldest messages', async () => {
    const history = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 60, strategy: 'remove_oldest', trimTargetPercent: 50 },
      { counter: countsAlways([10, 20, 20, 20, 10]) },
    )
    expect(result.target_token_limit).toBe(60)
    expect(result.final_token_count).toBe(40)
    expect(result.message_history).toEqual([{ role: 'user', content: 'three' }])
  })

  it('trims by message count', async () => {
    const history = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
    ]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 20, strategy: 'remove_oldest', trimMessageCount: 2, trimTargetPercent: 80 },
      { counter: countsAlways([5, 5, 5, 5, 5, 5]) },
    )
    expect(result.trimmed).toBe(true)
    expect(result.message_history).toEqual(history.slice(2))
  })
})

describe('summarize', () => {
  it('respects the percent and replaces the oldest', async () => {
    const history = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
    ]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 15, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([2, 4, 4, 4, 4, 2], [2, 2, 2, 2, 2]), summarize: ok() },
    )
    expect(result.summary_used).toBe(true)
    expect(result.summarize_percent).toBe(50)
    expect(result.message_history).toHaveLength(3)
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:/)
    expect(result.message_history.slice(1)).toEqual(history.slice(2))
  })

  it('covers enough of the oldest messages to fit in one pass', async () => {
    const history = history4()
    const call = ok('summary')
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 120, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([5, 60, 1, 60, 1, 60], [5, 10, 1, 60]), summarize: call },
    )
    expect(call.calls).toHaveLength(1)
    expect(userPrompt(call.calls[0])).toContain('three')
    expect(result.final_token_count).toBe(76)
    expect(result.generated_summary).toEqual({ text: 'summary', message_ids: ['m1', 'm2', 'm3'] })
    expect(result.message_history.slice(1)).toEqual([history[3]])
    expect(result.context_message_ids).toEqual(['m4'])
  })

  it('absorbs additional oldest messages until the context fits', async () => {
    const responses = ['first summary', 'expanded summary']
    const result = await trim(
      { messageHistory: history4(), userMessage: 'latest', contextLimit: 120, strategy: 'summarize', summarizePercent: 50 },
      {
        counter: countsSequence([5, 60, 1, 60, 1, 60], [5, 90, 1, 60], [5, 20, 60]),
        summarize: summarizer((_request, n) => summaryJson(responses[n - 1])),
      },
    )
    expect(result.summary_used).toBe(true)
    expect(result.final_token_count).toBe(85)
    expect(result.generated_summary).toEqual({ text: 'expanded summary', message_ids: ['m1', 'm2', 'm3', 'm4'] })
    expect(result.message_history[0]?.content).toMatch(/expanded summary$/)
    expect(result.message_history.slice(1)).toEqual([])
  })

  it('generates cached summary ids', async () => {
    const history = history4()
    const result = await trim(
      { messageHistory: history, contextLimit: 13, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([2, 4, 4, 4, 4], [2, 2, 2, 2]), summarize: ok() },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toEqual({ text: 'summary text', message_ids: ['m1', 'm2'] })
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:/)
    expect(result.message_history.slice(1)).toEqual(history.slice(2))
  })

  it('uses the message count', async () => {
    const history = history4()
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 15, strategy: 'summarize', summarizeMessageCount: 2 },
      { counter: countsSequence([2, 4, 4, 4, 4, 2], [2, 2, 2, 2, 2]), summarize: ok() },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toEqual({ text: 'summary text', message_ids: ['m1', 'm2'] })
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:/)
    expect(result.message_history.slice(1)).toEqual(history.slice(2))
  })

  it('uses the summary model for generation', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }]
    let calls = 0
    const call = ok()
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 6, strategy: 'summarize', summaryModel: 'summary-model-1' },
      {
        counter: countsBy((_model, texts) => {
          calls += 1
          return texts.map(() => (calls === 1 ? 3 : 1))
        }),
        summarize: call,
      },
    )
    expect(result.summary_used).toBe(true)
    expect(call.calls.map((request) => request.model)).toEqual(['summary-model-1'])
  })
})

describe('cached summaries', () => {
  it('applies a cached summary when the ids match', async () => {
    const history = [
      { id: 'm1', role: 'user', content: 'one' },
      { id: 'm2', role: 'assistant', content: 'two' },
      { id: 'm3', role: 'user', content: 'three' },
    ]
    const result = await trim(
      {
        messageHistory: history,
        contextLimit: 20,
        strategy: 'summarize',
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
      },
      { counter: countsSequence([10, 10, 10, 10], [2, 2, 2]) },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.trimmed).toBe(true)
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:/)
    expect(result.message_history.slice(1)).toEqual(history.slice(2))
  })

  it('ignores a cached summary whose ids mismatch', async () => {
    const history = [{ id: 'm1', role: 'user', content: 'one' }, { id: 'm2', role: 'assistant', content: 'two' }]
    const result = await trim(
      {
        messageHistory: history,
        contextLimit: 100,
        strategy: 'summarize',
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm9'] },
      },
      { counter: countsAlways([2, 2, 2]) },
    )
    expect(result.summary_used).toBe(false)
    expect(result.message_history).toEqual(history)
  })

  it('triggers a new summary when over the limit', async () => {
    const history = history4()
    const result = await trim(
      {
        messageHistory: history,
        contextLimit: 10,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
      },
      { counter: countsSequence([2, 6, 6, 6, 2], [2, 6, 6, 2], [2, 3, 3]), summarize: ok('refreshed summary') },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toEqual({ text: 'refreshed summary', message_ids: ['m1', 'm2', 'm3'] })
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:/)
    expect(result.message_history.slice(1)).toEqual([history[3]])
  })

  it('keeps the summary prefix when the refresh fails', async () => {
    const history = history4()
    const result = await trim(
      {
        messageHistory: history,
        contextLimit: 30,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
      },
      {
        counter: countsSequence([2, 20, 20, 20, 20], [2, 4, 20, 20], [2, 4, 20, 20], [2, 4, 20]),
        summarize: summarizer(() => ''),
      },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.final_token_count).toBe(26)
    expect(result.message_history[0]?.role).toBe('system')
    expect(result.message_history[0]?.content).toMatch(/cached summary$/)
    expect(result.message_history.slice(1)).toEqual([history[3]])
  })

  it('reuses the cached summary on incremental refresh', async () => {
    const result = await trim(
      {
        messageHistory: history4(),
        contextLimit: 10,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
        summaryRefreshStrategy: 'incremental',
      },
      { counter: countsSequence([2, 4, 4, 4, 4], [2, 2, 2, 2]) },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.message_history[0]?.content).toMatch(/^Summary of earlier conversation:\n/)
    expect(result.message_history[0]?.content).toMatch(/cached summary$/)
  })

  it('rebuilds the summary on a full refresh', async () => {
    const call = ok('fresh summary')
    const result = await trim(
      {
        messageHistory: history4(),
        contextLimit: 13,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1'] },
        summaryRefreshStrategy: 'full',
      },
      { counter: countsSequence([2, 4, 4, 4, 4], [2, 2, 4, 4, 4], [2, 2, 2, 2]), summarize: call },
    )
    expect(result.summary_used).toBe(true)
    // Rebuilt from the start of the history, not extended from the cache.
    expect(result.generated_summary).toEqual({ text: 'fresh summary', message_ids: ['m1', 'm2'] })
    expect(call.calls).toHaveLength(1)
    expect(userPrompt(call.calls[0])).toContain('User: one')
    expect(userPrompt(call.calls[0])).toContain('Assistant: two')
    expect(result.message_history[0]?.content).toMatch(/fresh summary$/)
  })

  it('reuses the cached summary on a full refresh until a refresh is needed', async () => {
    const call = summarizer(() => {
      throw new Error('not called')
    })
    const result = await trim(
      {
        messageHistory: history4(),
        contextLimit: 10,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
        summaryRefreshStrategy: 'full',
      },
      { counter: countsSequence([2, 4, 4, 4, 4], [2, 2, 2, 2]), summarize: call },
    )
    expect(call.calls).toHaveLength(0)
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.message_history[0]?.content).toMatch(/cached summary$/)
    expect(result.context_message_ids).toEqual(['m3', 'm4'])
  })

  it('passes the previous summary as context on an incremental refresh', async () => {
    const history = [
      ...history4(),
      { id: 'm5', role: 'user', content: 'five' },
      { id: 'm6', role: 'assistant', content: 'six' },
    ]
    const call = ok('merged summary with Alice and Bob')
    const result = await trim(
      {
        messageHistory: history,
        contextLimit: 10,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: {
          text: 'Alice greeted Bob. Key entities: Alice, Bob. Open threads: quest for treasure.',
          message_ids: ['m1', 'm2'],
        },
        summaryRefreshStrategy: 'incremental',
      },
      { counter: countsBy((_model, texts) => texts.map(() => 2)), summarize: call },
    )
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).not.toBeNull()
    expect(result.generated_summary?.message_ids).toContain('m1')
    expect(result.generated_summary?.message_ids).toContain('m2')
    expect(call.calls).toHaveLength(1)
    const system = systemPromptOf(call.calls[0])
    const user = userPrompt(call.calls[0])
    expect(system.toLowerCase().includes('preserve') || system.toLowerCase().includes('previous summary')).toBe(true)
    expect(user).toContain('Previous summary')
    expect(user).toContain('Alice')
    expect(user).toContain('Bob')
    expect(user).not.toContain('Assistant: Previous summary')
    expect(user).not.toContain('User: Previous summary')
    expect(user).toContain('User: three')
  })
})

describe('none', () => {
  it('keeps messages over the limit', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 1, strategy: 'none' },
      { counter: countsAlways([5, 5, 5, 5]) },
    )
    expect(result.trimmed).toBe(false)
    expect(result.message_history).toEqual(history)
    expect(result.final_token_count).toBe(result.original_token_count)
  })
})

describe('auto-summarize cadence', () => {
  const sixMessages = (): Entry[] => [
    ...history4(),
    { id: 'm5', role: 'user', content: 'five' },
    { id: 'm6', role: 'assistant', content: 'six' },
  ]
  const twos = () => countsBy((_model, texts) => texts.map(() => 2))
  const cadence = (messageHistory: Entry[], extra: Partial<ApplyContextTrimmingOptions> = {}, summarize: SummaryCall = ok()) => trim(
    { messageHistory, userMessage: 'latest', contextLimit: 100, strategy: 'summarize', summarizeEveryNMessages: 3, ...extra },
    { counter: twos(), summarize },
  )

  it('counts user turns, not total messages', async () => {
    const result = await cadence(sixMessages())
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).not.toBeNull()
    expect(result.message_history[0]?.role).toBe('system')
  })

  it('does not trigger below N user turns', async () => {
    const result = await cadence(history4(), {}, unexpectedSummarizer)
    expect(result.summary_used).toBe(false)
    expect(result.generated_summary).toBeNull()
  })

  it('does not trigger on a non-multiple of N user turns', async () => {
    const history = [...sixMessages(), { id: 'm7', role: 'user', content: 'seven' }, { id: 'm8', role: 'assistant', content: 'eight' }]
    const result = await cadence(history, {}, unexpectedSummarizer)
    expect(result.summary_used).toBe(false)
    expect(result.generated_summary).toBeNull()
  })

  it('triggers again at the next multiple', async () => {
    const history = Array.from({ length: 12 }, (_, i) => ({
      id: `m${i + 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `message ${i + 1}`,
    }))
    const result = await cadence(history)
    expect(result.summary_used).toBe(true)
    expect(result.generated_summary).not.toBeNull()
  })

  it('waits for the next multiple after a cached summary', async () => {
    const history = [...sixMessages(), { id: 'm7', role: 'user', content: 'seven' }, { id: 'm8', role: 'assistant', content: 'eight' }]
    const result = await cadence(history, {
      summarizeEveryNMessages: 2,
      cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
      summaryRefreshStrategy: 'incremental',
    }, unexpectedSummarizer)
    expect(result.summary_used).toBe(true)
    expect(result.summary_in_context).toBe(true)
    expect(result.generated_summary).toBeNull()
  })
})

describe('reported knobs (percent vs count)', () => {
  it('omits the percent in message-count mode', async () => {
    const history = history4().map(({ id: _id, ...rest }) => rest)
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 10, strategy: 'summarize', summarizeMessageCount: 2 },
      { counter: countsSequence([2, 4, 4, 4, 4, 2], [2, 2, 2, 2, 2]), summarize: ok() },
    )
    expect(result.summary_used).toBe(true)
    expect(result.summarize_percent).toBeNull()
    expect(result.summarize_message_count).toBe(2)
  })

  it('keeps the percent and omits the count in percent mode', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 60, strategy: 'summarize', summarizePercent: 33 },
      { counter: countsSequence([10, 20, 20, 20, 10], [5, 5, 5, 10]), summarize: ok() },
    )
    expect(result.summarize_percent).toBe(33)
    expect(result.summarize_message_count).toBeNull()
  })

  it('omits the percent for remove_oldest by count', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 10, strategy: 'remove_oldest', trimMessageCount: 2 },
      { counter: countsAlways([2, 5, 5, 5, 3]) },
    )
    expect(result.trimmed).toBe(true)
    expect(result.trim_target_percent).toBeNull()
    expect(result.trim_message_count).toBe(2)
  })

  it('keeps the percent for remove_oldest by percent', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 60, strategy: 'remove_oldest', trimTargetPercent: 50 },
      { counter: countsAlways([10, 20, 20, 20, 10]) },
    )
    expect(result.trimmed).toBe(true)
    expect(result.trim_target_percent).toBe(50)
    expect(result.trim_message_count).toBeNull()
  })

  it('clears both knobs for none', async () => {
    const history = [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }]
    const result = await trim(
      {
        messageHistory: history,
        userMessage: 'latest',
        contextLimit: 100,
        strategy: 'none',
        summarizePercent: 50,
        summarizeMessageCount: 10,
        trimTargetPercent: 50,
        trimMessageCount: 10,
      },
      { counter: countsAlways([2, 2, 2, 2]) },
    )
    expect(result.summarize_percent).toBeNull()
    expect(result.summarize_message_count).toBeNull()
    expect(result.trim_target_percent).toBeNull()
    expect(result.trim_message_count).toBeNull()
  })

  it('rounds percents half to even like Python', async () => {
    const history = [{ role: 'user', content: 'one' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 100, strategy: 'summarize', summarizePercent: 12.5 },
      { counter: countsAlways([1, 1, 1]) },
    )
    expect(result.summarize_percent).toBe(12)
  })
})

describe('large chats on a small configured chunk', () => {
  const wordCounts = countsBy((_model, texts) => texts.map(wordCount))
  const longHistory = (n: number, words = 100): Entry[] => Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: Array(words).fill(`w${i}`).join(' '),
  }))

  it('fits a chat far over budget with a small message count', async () => {
    const history = longHistory(40)
    const call = ok('short recap')
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 2000, strategy: 'summarize', summarizeMessageCount: 2 },
      { counter: wordCounts, summarize: call },
    )
    expect(call.calls).toHaveLength(1)
    expect(result.summary_failed).toBe(false)
    expect(result.summary_used).toBe(true)
    expect(result.final_token_count).toBeLessThanOrEqual(result.target_token_limit as number)
    const covered = result.generated_summary?.message_ids ?? []
    expect(covered).toEqual(covered.map((_, i) => `m${i}`))
    expect(covered.length).toBeGreaterThan(2)
    expect(result.message_history.slice(1)).toEqual(history.slice(covered.length))
  })

  const failing = () => summarizer(() => {
    throw new Error('summary model unavailable')
  })

  it('keeps the matching cached summary when a full refresh fails', async () => {
    const history = longHistory(30)
    const cachedIds = Array.from({ length: 10 }, (_, i) => `m${i}`)
    const result = await trim(
      {
        messageHistory: history,
        userMessage: 'latest',
        contextLimit: 1500,
        strategy: 'summarize',
        summarizeMessageCount: 2,
        cachedSummary: { text: 'the cached recap', message_ids: cachedIds },
        summaryRefreshStrategy: 'full',
      },
      { counter: wordCounts, summarize: failing() },
    )
    expect(result.message_history[0]?.content).toMatch(/the cached recap$/)
    expect(result.summary_used).toBe(true)
    expect(result.summary_in_context).toBe(true)
    expect(result.generated_summary).toBeNull()
    expect(result.final_token_count).toBeLessThanOrEqual(result.target_token_limit as number)
    const keptIds = result.message_history.slice(1).map((message) => message.id)
    expect(keptIds.length).toBeGreaterThan(0)
    expect(keptIds[keptIds.length - 1]).toBe('m29')
    expect(keptIds.filter((id) => cachedIds.includes(id as string))).toEqual([])
  })

  it('keeps using the cached summary when a cadence full refresh fails', async () => {
    const history = longHistory(12, 10)
    const result = await trim(
      {
        messageHistory: history,
        userMessage: 'latest',
        contextLimit: 10_000,
        strategy: 'summarize',
        summarizeMessageCount: 2,
        summarizeEveryNMessages: 2,
        cachedSummary: { text: 'the cached recap', message_ids: ['m0', 'm1', 'm2', 'm3'] },
        lastSummarizedMessageId: 'm3',
        summaryRefreshStrategy: 'full',
      },
      { counter: wordCounts, summarize: failing() },
    )
    expect(result.message_history[0]?.content).toMatch(/the cached recap$/)
    expect(result.message_history.slice(1)).toEqual(history.slice(4))
    expect(result.summary_used).toBe(true)
    expect(result.summary_failed).toBe(true)
  })
})

describe('summarizer transcript', () => {
  it('allows ten minutes', () => {
    expect(SUMMARIZE_DEADLINE_SECONDS).toBe(600)
  })

  it('uses fixed User and Assistant labels', async () => {
    const history = [
      { id: 'm1', role: 'user', content: 'hello there' },
      { id: 'm2', role: 'assistant', content: 'general kenobi' },
      { id: 'm3', role: 'user', content: 'three' },
      { id: 'm4', role: 'assistant', content: 'four' },
    ]
    const call = ok()
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 15, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([2, 4, 4, 4, 4, 2], [2, 2, 2, 2, 2]), summarize: call },
    )
    expect(result.generated_summary?.message_ids).toEqual(['m1', 'm2'])
    expect(call.calls).toHaveLength(1)
    expect(systemPromptOf(call.calls[0])).toContain('Use "User" for the user and "Assistant" for the assistant')
    expect(userPrompt(call.calls[0])).toContain('User: hello there\n\nAssistant: general kenobi')
  })

  it('lists key entities and open threads', async () => {
    const call = summarizer(() => JSON.stringify({
      summary: 'They debugged the parser.',
      key_entities: ['Alice', 'parser.py'],
      open_threads: ['flaky test', 'release date'],
    }))
    const result = await trim(
      { messageHistory: history4(), userMessage: 'latest', contextLimit: 15, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([2, 4, 4, 4, 4, 2], [2, 2, 2, 2, 2]), summarize: call },
    )
    const expected = 'They debugged the parser.\n\nKey entities: Alice, parser.py\n\nOpen threads: flaky test; release date'
    expect(result.generated_summary?.text).toBe(expected)
    expect(result.message_history[0]?.content).toBe(`Summary of earlier conversation:\n${expected}`)
  })

  it('sends every summarizer call, initial and expansion, through the injected call', async () => {
    const responses = ['first summary', 'expanded summary']
    const call = summarizer((_request, n) => summaryJson(responses[n - 1]))
    const result = await trim(
      { messageHistory: history4(), userMessage: 'latest', contextLimit: 120, strategy: 'summarize', summarizePercent: 50 },
      { counter: countsSequence([5, 60, 1, 60, 1, 60], [5, 90, 1, 60], [5, 20, 60]), summarize: call },
    )
    expect(result.generated_summary?.text).toBe('expanded summary')
    expect(call.calls).toHaveLength(2)
    expect(call.calls.every((request) => request.model === 'Qwen/Qwen3.6-27B-TEE')).toBe(true)
  })

  it('sends a cached summary refresh through the injected call', async () => {
    const call = ok('refreshed summary')
    const result = await trim(
      {
        messageHistory: history4(),
        contextLimit: 10,
        strategy: 'summarize',
        summarizePercent: 50,
        cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
      },
      { counter: countsSequence([2, 6, 6, 6, 2], [2, 6, 6, 2], [2, 3, 3]), summarize: call },
    )
    expect(result.generated_summary?.message_ids).toEqual(['m1', 'm2', 'm3'])
    expect(call.calls).toHaveLength(1)
  })
})

describe('pass-through (billing) refusals', () => {
  const scenarios: Record<string, [unknown, unknown[][], number, string | null, number]> = {
    'initial summary': [null, [[5, 60, 1, 60, 1, 60], [5, 90, 1, 60], [5, 20, 60]], 120, 'latest', 1],
    'expansion round': [null, [[5, 60, 1, 60, 1, 60], [5, 90, 1, 60], [5, 20, 60]], 120, 'latest', 2],
    'cached summary refresh': [
      { text: 'cached summary', message_ids: ['m1', 'm2'] },
      [[2, 6, 6, 6, 2], [2, 6, 6, 2], [2, 3, 3]],
      10,
      null,
      1,
    ],
  }
  const refusals: Array<[string, () => BillingRefusal]> = [
    ['balance-402', () => new BillingRefusal(402, 'Insufficient balance')],
    ['reconnect', () => new BillingRefusal(401, 'reconnect')],
  ]

  for (const [scenario, [cached, counts, contextLimit, userMessage, refusedCall]] of Object.entries(scenarios)) {
    for (const [label, make] of refusals) {
      it(`propagates instead of retrying or hard trimming (${scenario}, ${label})`, async () => {
        const refusal = make()
        const call = summarizer((_request, n) => {
          if (n === refusedCall) throw refusal
          return summaryJson(`summary ${n}`)
        })
        const run = trim(
          {
            messageHistory: history4(),
            userMessage,
            contextLimit,
            strategy: 'summarize',
            summarizePercent: 50,
            cachedSummary: cached,
          },
          { counter: countsSequence(...counts), summarize: call, isPassThroughError: isBillingRefusal },
        )
        await expect(run).rejects.toBe(refusal)
        expect(call.calls).toHaveLength(refusedCall)
      })
    }
  }
})

describe('heuristic counts', () => {
  it('still trims with the 4-chars/token heuristic', async () => {
    const history = [
      { role: 'user', content: 'a'.repeat(400) },
      { role: 'assistant', content: 'b'.repeat(400) },
      { role: 'user', content: 'c'.repeat(400) },
    ]
    const result = await trim({ messageHistory: history, userMessage: 'latest', contextLimit: 250, strategy: 'remove_oldest' })
    // "system: system" 3 + "user: a*400" 101 + "assistant: b*400" 102 + "user: c*400" 101 + "user: latest" 3.
    expect(result.original_token_count).toBe(310)
    expect(result.trimmed).toBe(true)
    expect(result.message_history).toEqual([history[2]])
    expect(result.final_token_count).toBeLessThanOrEqual(250)
  })
})
