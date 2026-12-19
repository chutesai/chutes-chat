import { describe, expect, it } from 'vitest'

import {
  BillingRefusal,
  countsAlways,
  countsBy,
  factsWith,
  isBillingRefusal,
  summarizer,
  summaryJson,
  unexpectedSummarizer,
  userPrompt,
  withSingleLengthCount,
} from './test-support'
import type { TokenCounter } from './tokens'
import {
  applyContextTrimming,
  checkCachedSummaryMatch,
  MAX_SUMMARIZER_LLM_CALLS,
  parseSummaryResponse,
  PER_MESSAGE_OVERHEAD_FREE_COUNT,
  PER_MESSAGE_TOKEN_OVERHEAD,
  stripThinkBlocks,
  summarizeMessages,
  SUMMARY_RESPONSE_SCHEMA,
  type ApplyContextTrimmingOptions,
  type SummarizerDeps,
} from './trimming'
import type { Entry, SummaryCall } from './types'

function trim(
  options: Partial<ApplyContextTrimmingOptions> & { messageHistory: unknown; contextLimit: number | null },
  deps: { counter?: TokenCounter; summarize?: SummaryCall } & Partial<SummarizerDeps> = {},
) {
  return applyContextTrimming(
    { model: 'test-model', systemPrompt: 'system', userMessage: null, ...options },
    { summarize: unexpectedSummarizer, ...deps },
  )
}

const lines = (n: number): Entry[] => Array.from({ length: n }, (_, i) => ({
  id: `m${i}`,
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `line ${i}`,
}))

describe('parseSummaryResponse', () => {
  it('treats a JSON array as a parse failure', () => {
    expect(parseSummaryResponse('["a", "b"]')).toBeNull()
  })

  it('treats a JSON scalar as a parse failure', () => {
    expect(parseSummaryResponse('"just a string"')).toBeNull()
    expect(parseSummaryResponse('123')).toBeNull()
  })

  it('treats truncated JSON as a parse failure', () => {
    expect(parseSummaryResponse('{"summary": "cut off mid')).toBeNull()
  })

  it('accepts plain prose', () => {
    expect(parseSummaryResponse('They met at the tavern.')).toBe('They met at the tavern.')
  })

  it('degrades wrong nested types', () => {
    expect(parseSummaryResponse('{"summary": "ok", "key_entities": "not-a-list", "open_threads": null}')).toBe('ok')
  })

  it('renders key entities', () => {
    expect(parseSummaryResponse('{"summary": "ok", "key_entities": ["Alice", "repo"], "open_threads": ["ship it"]}'))
      .toBe('ok\n\nKey entities: Alice, repo\n\nOpen threads: ship it')
  })

  it('accepts key_characters as an alias of key_entities', () => {
    expect(parseSummaryResponse('{"summary": "ok", "key_characters": ["Alice"], "open_threads": []}')).toBe('ok\n\nKey entities: Alice')
  })
})

describe('stripThinkBlocks', () => {
  it('removes closed blocks and cuts at an unclosed tag', () => {
    expect(stripThinkBlocks('a<think>x</think>b')).toBe('ab')
    expect(stripThinkBlocks('a<think>x</think>b<think>y</think>c')).toBe('abc')
    expect(stripThinkBlocks('a<think>never closed')).toBe('a')
    expect(stripThinkBlocks('')).toBe('')
    expect(stripThinkBlocks(null)).toBe('')
  })

  it('is fast on adversarial input', () => {
    const adversarial = '<think>'.repeat(20_000) + 'x'.repeat(100_000)
    const started = performance.now()
    expect(stripThinkBlocks(adversarial)).toBe('')
    expect(performance.now() - started).toBeLessThan(5000)
  })
})

describe('summarizeMessages coverage', () => {
  it('excludes messages dropped by the length retry from the covered set', async () => {
    const call = summarizer((_request, n) => (n === 1
      ? { text: 'partial', finishReason: 'length' }
      : { text: '{"summary": "s", "key_entities": [], "open_threads": []}', finishReason: 'stop' }))
    const [text, covered] = await summarizeMessages(lines(8), 'test-model', {}, { summarize: call })
    expect(text).toBe('s')
    // The two newest lines left the accepted summary's input: a prefix is covered.
    expect(covered.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('covers everything without a retry', async () => {
    const call = summarizer(() => '{"summary": "s", "key_entities": [], "open_threads": []}')
    const [text, covered] = await summarizeMessages(
      [{ id: 'm1', role: 'user', content: 'one' }, { id: 'm2', role: 'assistant', content: 'two' }],
      'test-model',
      {},
      { summarize: call },
    )
    expect(text).toBe('s')
    expect(covered.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('leaves a shrunk summary that still matches on the next turn', async () => {
    const counter = countsBy((_model, texts) => texts.map((text, index) => {
      if (index === 0) return 1
      return text.startsWith('system: Summary of earlier') ? 4 : 10
    }))
    const call = summarizer((_request, n) => (n === 1
      ? { text: 'partial', finishReason: 'length' }
      : '{"summary": "s", "key_entities": [], "open_threads": []}'))

    // Turn 1: 81 tokens against 70 -> summarize m0..m3; the first attempt
    // hits the output cap and the retry sends a shrunk input.
    const first = await trim(
      { messageHistory: lines(8), contextLimit: 70, strategy: 'summarize', summarizePercent: 50 },
      { counter, summarize: call },
    )
    const generated = first.generated_summary
    expect(generated).not.toBeNull()
    expect(generated?.message_ids).toEqual(['m0', 'm1', 'm2'])
    expect(first.context_message_ids).toEqual(['m3', 'm4', 'm5', 'm6', 'm7'])

    // Turn 2: the cached summary matches the prefix and the context fits with it.
    expect(checkCachedSummaryMatch(lines(9), generated)).toEqual([true, 3])
    const callsBefore = call.calls.length
    const second = await trim(
      { messageHistory: lines(9), contextLimit: 70, strategy: 'summarize', summarizePercent: 50, cachedSummary: generated },
      { counter, summarize: call },
    )
    expect(call.calls.length).toBe(callsBefore)
    expect(second.summary_used).toBe(true)
    expect(second.generated_summary).toBeNull()
    expect(second.context_message_ids).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm8'])
  })
})

describe('summarizer call budget', () => {
  it('bounds the calls', async () => {
    const call = summarizer(() => '{"trunc')
    const budget = { llmCalls: 2 }
    const [text, covered] = await summarizeMessages(
      [{ id: 'm1', role: 'user', content: 'one' }],
      'test-model',
      { budget },
      { summarize: call },
    )
    expect(text).toBeNull()
    expect(covered).toEqual([])
    // A budget of 2 < the 3 parse retries: only 2 calls.
    expect(call.calls).toHaveLength(2)
    expect(budget.llmCalls).toBe(0)
    expect(MAX_SUMMARIZER_LLM_CALLS).toBeGreaterThanOrEqual(3)
  })
})

describe('the summarizer request', () => {
  it('carries the summary model, the structured output schema and the default temperature', async () => {
    const call = summarizer(() => '{"summary": "s", "key_entities": [], "open_threads": []}')
    const [text] = await summarizeMessages([{ id: 'm1', role: 'user', content: 'one' }], 'sum-model', {}, { summarize: call })
    expect(text).toBe('s')
    expect(call.calls[0]?.model).toBe('sum-model')
    expect(call.calls[0]?.responseFormat).toBe(SUMMARY_RESPONSE_SCHEMA)
    expect(call.calls[0]?.temperature).toBe(0.7)
    expect(call.calls[0]?.maxTokens).toBe(8192)
  })

  for (const [label, refusal] of [
    ['402', new BillingRefusal(402, 'Insufficient balance')],
    ['401', new BillingRefusal(401)],
    ['not-connected', new BillingRefusal(0, 'not_connected')],
  ] as const) {
    it(`re-raises a pass-through refusal without retrying (${label})`, async () => {
      const call = summarizer(() => {
        throw refusal
      })
      const budget = { llmCalls: MAX_SUMMARIZER_LLM_CALLS }
      await expect(summarizeMessages(lines(4), 'sum-model', { budget }, { summarize: call, isPassThroughError: isBillingRefusal }))
        .rejects.toBe(refusal)
      expect(call.calls).toHaveLength(1)
      expect(budget.llmCalls).toBe(MAX_SUMMARIZER_LLM_CALLS - 1)
    })
  }
})

describe('remove_oldest minimum viable set', () => {
  it('keeps the latest user turn under an explicit trim count', async () => {
    const history = [
      { id: 'm1', role: 'user', content: 'one' },
      { id: 'm2', role: 'assistant', content: 'two' },
      { id: 'm3', role: 'user', content: 'three' },
      { id: 'm4', role: 'assistant', content: 'four' },
    ]
    const result = await trim(
      { messageHistory: history, contextLimit: 15, strategy: 'remove_oldest', trimMessageCount: 99 },
      { counter: countsAlways([5, 5, 5, 5, 5]) },
    )
    const kept = result.message_history.map((m) => m.id)
    expect(kept).toContain('m3')
    expect(kept).toContain('m4')
    expect(result.trimmed).toBe(true)
  })

  it('never empties the history and reports the over-limit total', async () => {
    const history = [{ id: 'm1', role: 'user', content: 'one' }, { id: 'm2', role: 'assistant', content: 'two' }]
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 10, strategy: 'remove_oldest', trimTargetPercent: 100 },
      { counter: countsAlways([5, 25, 25, 5]) },
    )
    expect(result.message_history.map((m) => m.id)).toEqual(['m2'])
    expect(result.final_token_count as number).toBeGreaterThan(result.target_token_limit as number)
  })
})

describe('summary_failed', () => {
  const sixLines = () => Array.from({ length: 6 }, (_, i) => ({
    id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `c${i}`,
  }))

  it('flags a failed summarization over the limit', async () => {
    const result = await trim(
      { messageHistory: sixLines(), userMessage: 'latest', contextLimit: 60, strategy: 'summarize', summarizePercent: 90 },
      { counter: countsAlways([5, 20, 20, 20, 20, 20, 20, 5]), summarize: summarizer(() => '{"trunc') },
    )
    expect(result.summary_failed).toBe(true)
    expect(result.summary_failure_reason).toBeTruthy()
    expect(result.summary_used).toBe(false)
    expect(result.generated_summary).toBeNull()
    expect(result.summary_in_context).toBe(false)
    expect(result.trimmed).toBe(true)
  })

  it('flags a failed auto-summarize under the limit', async () => {
    const history = sixLines().slice(0, 4)
    const result = await trim(
      {
        messageHistory: history,
        userMessage: 'latest',
        contextLimit: 1000,
        strategy: 'summarize',
        summarizePercent: 50,
        summarizeEveryNMessages: 1,
      },
      { counter: countsAlways([5, 5, 5, 5, 5, 5]), summarize: summarizer(() => '{"trunc') },
    )
    expect(result.summary_failed).toBe(true)
    expect(result.summary_used).toBe(false)
    expect(result.message_history).toEqual(history)
    expect(result.trimmed).toBe(false)
  })

  it('does not flag a successful summarization', async () => {
    let calls = 0
    const counter = countsBy((_model, texts) => {
      calls += 1
      if (calls === 1) return [5, ...Array(texts.length - 2).fill(20), 5]
      return texts.map(() => 5)
    })
    const result = await trim(
      { messageHistory: sixLines(), userMessage: 'latest', contextLimit: 60, strategy: 'summarize', summarizePercent: 90 },
      { counter, summarize: summarizer(() => ({ text: summaryJson('s'), finishReason: 'stop' })) },
    )
    expect(result.summary_failed).toBe(false)
    expect(result.summary_failure_reason).toBeNull()
    expect(result.summary_used).toBe(true)
    expect(result.summary_in_context).toBe(true)
  })
})

describe('per-message overhead', () => {
  it('keeps the full target on short chats', async () => {
    const result = await trim(
      {
        messageHistory: [{ id: 'm1', role: 'user', content: 'one' }, { id: 'm2', role: 'assistant', content: 'two' }],
        userMessage: 'latest',
        contextLimit: 100,
        strategy: 'remove_oldest',
      },
      { counter: countsAlways([5, 5, 5, 5]) },
    )
    expect(result.target_token_limit).toBe(100)
  })

  it('reserves the per-message overhead on long chats', async () => {
    const n = PER_MESSAGE_OVERHEAD_FREE_COUNT + 18
    const history = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `c${i}` }))
    const result = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 1000, strategy: 'remove_oldest' },
      { counter: countsAlways(Array(n + 2).fill(2)) },
    )
    const counted = n + 1
    expect(result.target_token_limit).toBe(1000 - PER_MESSAGE_TOKEN_OVERHEAD * (counted - PER_MESSAGE_OVERHEAD_FREE_COUNT))
  })

  it('reports the template overhead of the final prompt', async () => {
    const n = 100
    const history = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `c${i}` }))
    const twoEach = countsBy((_model, texts) => texts.map(() => 2))
    const overhead = (count: number) => PER_MESSAGE_TOKEN_OVERHEAD * Math.max(0, count - PER_MESSAGE_OVERHEAD_FREE_COUNT)
    const untrimmed = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: null, strategy: 'none' },
      { counter: twoEach },
    )
    const trimmed = await trim(
      { messageHistory: history, userMessage: 'latest', contextLimit: 400, strategy: 'remove_oldest' },
      { counter: twoEach },
    )
    expect(untrimmed.template_overhead_tokens).toBe(overhead(n + 1))
    expect(trimmed.trimmed).toBe(true)
    const kept = trimmed.message_history.length
    expect(kept).toBeLessThan(n)
    expect(trimmed.template_overhead_tokens).toBe(overhead(kept + 1))
    expect((trimmed.final_token_count as number) + trimmed.template_overhead_tokens).toBeLessThanOrEqual(400)
  })

  it('counts post-history instructions with the system prompt', async () => {
    const counter = countsBy((_model, texts) => texts.map(() => 1))
    await trim(
      {
        systemPrompt: 'SYSTEM-PROMPT-TEXT',
        messageHistory: [{ id: 'm1', role: 'user', content: 'one' }],
        userMessage: 'latest',
        contextLimit: 100,
        strategy: 'remove_oldest',
        postHistoryInstructions: 'PHI-INSTRUCTION-TEXT',
      },
      { counter },
    )
    expect(counter.texts.length).toBeGreaterThan(0)
    const systemText = counter.texts[0]?.[0] ?? ''
    expect(systemText).toContain('SYSTEM-PROMPT-TEXT')
    expect(systemText).toContain('PHI-INSTRUCTION-TEXT')
  })
})

describe('malformed inputs', () => {
  it('degrade instead of throwing', async () => {
    const result = await trim(
      {
        messageHistory: [
          'not-a-dict',
          { id: 'm1', role: 123, content: { nested: 'dict' } },
          { id: 'm2', role: 'assistant', content: null },
          { id: 'm3', role: 'user', content: 'fine' },
        ],
        userMessage: 'latest',
        contextLimit: 100,
        strategy: 'summarize',
        cachedSummary: { text: 42, message_ids: 'not-a-list' },
      },
      { counter: countsBy((_model, texts) => texts.map(() => 1)) },
    )
    expect(result.message_history.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(result.summary_used).toBe(false)
  })

  it('ignore a cached summary of the wrong container type', async () => {
    const result = await trim(
      {
        messageHistory: [{ id: 'm1', role: 'user', content: 'one' }],
        userMessage: 'latest',
        contextLimit: 100,
        strategy: 'summarize',
        cachedSummary: ['totally', 'wrong'],
      },
      { counter: countsBy((_model, texts) => texts.map(() => 1)) },
    )
    expect(result.summary_used).toBe(false)
  })

  it('count non-string content the way Python str() prints it', async () => {
    const counter = countsBy((_model, texts) => texts.map(() => 1))
    await trim(
      {
        messageHistory: [{ id: 'm1', role: 'user', content: { nested: 'dict', n: [1, true, null] } }],
        userMessage: null,
        contextLimit: 100,
        strategy: 'none',
      },
      { counter },
    )
    expect(counter.texts[0]?.[1]).toBe("user: {'nested': 'dict', 'n': [1, True, None]}")
  })
})

describe('summary budget against the model window', () => {
  it('clamps the completion budget into the window', async () => {
    const call = summarizer(() => '{"summary": "s", "key_entities": [], "open_threads": []}')
    const [text, covered] = await summarizeMessages(
      [{ id: 'm1', role: 'user', content: 'x'.repeat(738_000) }],
      'Qwen/Qwen3.6-27B-TEE',
      {},
      { summarize: call, facts: factsWith({ contextLength: 196_608 }), counter: withSingleLengthCount() },
    )
    expect(text).toBe('s')
    expect(covered.map((m) => m.id)).toEqual(['m1'])
    const maxTokens = call.calls[0]?.maxTokens as number
    expect(maxTokens).toBeLessThanOrEqual(196_608 - 184_500)
    expect(maxTokens).toBeGreaterThanOrEqual(2048)
  })

  it('shrinks the input before the request when the window is too small', async () => {
    const messages = Array.from({ length: 8 }, (_, i) => ({
      id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `line ${i} ${'y'.repeat(10_000)}`,
    }))
    const call = summarizer(() => '{"summary": "s", "key_entities": [], "open_threads": []}')
    const [text, covered] = await summarizeMessages(
      messages,
      'test-model',
      {},
      { summarize: call, facts: factsWith({ contextLength: 16_384 }), counter: withSingleLengthCount() },
    )
    expect(text).toBe('s')
    const coveredIds = covered.map((m) => m.id)
    expect(coveredIds.length).toBeGreaterThan(0)
    expect(coveredIds.length).toBeLessThan(8)
    expect(coveredIds).toEqual(coveredIds.map((_, i) => `m${i}`))
    const request = call.calls[0]
    const payload = userPrompt(request)
    expect(payload).not.toContain('line 7 ')
    const maxTokens = request?.maxTokens as number
    expect(maxTokens).toBeGreaterThanOrEqual(2048)
    const measured = Math.floor(((request?.messages[0]?.content as string).length + 1 + payload.length) / 4)
    expect(measured + maxTokens).toBeLessThanOrEqual(16_384)
  })

  it('shrinks the input after a 400 and retries', async () => {
    const payloadChars: number[] = []
    const call = summarizer((request, n) => {
      payloadChars.push(userPrompt(request).length)
      if (n === 1) throw Object.assign(new Error("Client error '400 Bad Request'"), { status: 400 })
      return '{"summary": "s", "key_entities": [], "open_threads": []}'
    })
    const [text, covered] = await summarizeMessages(
      lines(8),
      'test-model',
      {},
      { summarize: call, facts: factsWith({ contextLength: 196_608 }) },
    )
    expect(text).toBe('s')
    expect(call.calls).toHaveLength(2)
    expect(payloadChars[1]).toBeLessThan(payloadChars[0] as number)
    expect(covered.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('clamps max_tokens to the summary model output cap', async () => {
    const call = summarizer(() => '{"summary": "s", "key_entities": [], "open_threads": []}')
    await summarizeMessages(
      [{ id: 'm1', role: 'user', content: 'one' }],
      'small-output',
      {},
      { summarize: call, facts: factsWith({ contextLength: 131_072, maxOutputLength: 4096 }) },
    )
    expect(call.calls[0]?.maxTokens).toBe(4096)
  })
})
