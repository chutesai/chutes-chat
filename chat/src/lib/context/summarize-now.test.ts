import { describe, expect, it } from 'vitest'

import {
  BillingRefusal,
  countsBy,
  factsWith,
  isBillingRefusal,
  summarizer,
  summaryJson,
  userPrompt,
  withSingleLengthCount,
} from './test-support'
import {
  applyContextTrimming,
  DEFAULT_SUMMARY_MODEL,
  NothingToSummarizeError,
  SummarizationError,
  summarizeNowCore,
  type SummarizeMessagesImpl,
  type SummarizeNowCoreOptions,
  type SummarizerDeps,
} from './trimming'
import type { Entry } from './types'

/** U1 A1 U2 A2 ... with ids m1, m2, ... */
function history(userTurns: number, trailingReply = true): Entry[] {
  const entries: Entry[] = []
  for (let turn = 1; turn <= userTurns; turn += 1) {
    entries.push({ id: `m${entries.length + 1}`, role: 'user', content: `user ${turn}` })
    if (turn < userTurns || trailingReply) {
      entries.push({ id: `m${entries.length + 1}`, role: 'assistant', content: `reply ${turn}` })
    }
  }
  return entries
}

const idsOf = (messages: readonly Entry[]) => messages.map((m) => m.id)

interface StubCall {
  messages: Entry[]
  previousSummary: string | null | undefined
  model: string
  deps: SummarizerDeps
}

/** Stands in for summarizeMessages: records each call and covers the first `cover` messages (all by default). */
function stubSummarizer(cover: number | null = null, text = 'new summary'): SummarizeMessagesImpl & { calls: StubCall[] } {
  const calls: StubCall[] = []
  const fn = (async (messages, model, options, deps) => {
    calls.push({ messages: [...messages], previousSummary: options.previousSummary, model, deps })
    const covered = cover === null ? messages : messages.slice(0, cover)
    return [`${text} ${calls.length}`, [...covered]]
  }) as SummarizeMessagesImpl & { calls: StubCall[] }
  fn.calls = calls
  return fn
}

const noCall = summarizer(() => {
  throw new Error('the LLM must not be called')
})

const run = (options: Partial<SummarizeNowCoreOptions>, impl?: SummarizeMessagesImpl, deps: Partial<SummarizerDeps> = {}) => summarizeNowCore(
  { messageHistory: [], ...options },
  { summarize: noCall, ...deps },
  impl,
)

describe('summarize now', () => {
  it('folds everything before the latest user turn', async () => {
    const stub = stubSummarizer()
    const result = await run({ messageHistory: history(3), summaryModel: 'sum-model' }, stub)
    expect(idsOf(stub.calls[0]?.messages ?? [])).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(stub.calls[0]?.previousSummary).toBeNull()
    expect(result.generated_summary).toEqual({ text: 'new summary 1', message_ids: ['m1', 'm2', 'm3', 'm4'] })
    expect(result.summarized_count).toBe(4)
    expect(result.unsummarized_count).toBe(0)
    expect(result.summary_model).toBe('sum-model')
  })

  it('keeps the trailing user turn', async () => {
    const result = await run({ messageHistory: history(3, false) }, stubSummarizer())
    expect(result.generated_summary.message_ids).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(result.summary_model).toBe(DEFAULT_SUMMARY_MODEL)
  })

  it('extends the matching cached summary incrementally', async () => {
    const stub = stubSummarizer()
    const result = await run({
      messageHistory: history(4),
      cachedSummary: { text: 'old summary', message_ids: ['m1', 'm2'] },
      summaryRefreshStrategy: 'incremental',
    }, stub)
    expect(idsOf(stub.calls[0]?.messages ?? [])).toEqual(['m3', 'm4', 'm5', 'm6'])
    expect(stub.calls[0]?.previousSummary).toBe('old summary')
    expect(result.generated_summary.message_ids).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    expect(result.summarized_count).toBe(4)
  })

  it('rebuilds from the start seeded with the cache on a full refresh', async () => {
    const stub = stubSummarizer()
    const result = await run({
      messageHistory: history(4),
      cachedSummary: { text: 'old summary', message_ids: ['m1', 'm2'] },
      summaryRefreshStrategy: 'full',
    }, stub)
    expect(idsOf(stub.calls[0]?.messages ?? [])).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    expect(stub.calls[0]?.previousSummary).toBe('old summary')
    expect(result.generated_summary.message_ids).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
  })

  it('rebuilds from the start when the cache does not match', async () => {
    const stub = stubSummarizer()
    const result = await run({ messageHistory: history(3), cachedSummary: { text: 'other branch', message_ids: ['x1', 'x2'] } }, stub)
    expect(stub.calls[0]?.previousSummary).toBe('other branch')
    expect(result.generated_summary.message_ids).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('keeps folding when a pass covers only part', async () => {
    const stub = stubSummarizer(4)
    const result = await run({ messageHistory: history(4) }, stub)
    expect(stub.calls).toHaveLength(2)
    expect(idsOf(stub.calls[1]?.messages ?? [])).toEqual(['m5', 'm6'])
    expect(stub.calls[1]?.previousSummary).toBe('new summary 1')
    expect(result.generated_summary).toEqual({ text: 'new summary 2', message_ids: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'] })
  })

  it('reports what a stalled summarizer left out', async () => {
    let calls = 0
    const impl: SummarizeMessagesImpl = async (messages) => {
      calls += 1
      return calls === 1 ? ['partial', messages.slice(0, 2)] : [null, []]
    }
    const result = await run({ messageHistory: history(4) }, impl)
    expect(result.generated_summary).toEqual({ text: 'partial', message_ids: ['m1', 'm2'] })
    expect(result.summarized_count).toBe(2)
    expect(result.unsummarized_count).toBe(4)
  })

  it('throws when the summarizer produces nothing', async () => {
    const impl: SummarizeMessagesImpl = async () => [null, []]
    await expect(run({ messageHistory: history(3) }, impl)).rejects.toBeInstanceOf(SummarizationError)
    await expect(run({ messageHistory: history(3) }, impl)).rejects.toThrow(
      "Summarization failed. Try again, or pick a different Summary Model in the chat's context settings.",
    )
  })

  it('refuses when there is nothing new to summarize', async () => {
    const stub = stubSummarizer()
    await expect(run({ messageHistory: history(3), cachedSummary: { text: 'old', message_ids: ['m1', 'm2', 'm3', 'm4'] } }, stub))
      .rejects.toThrow(new NothingToSummarizeError('Everything before your latest message is already summarized.'))
    await expect(run({ messageHistory: history(1) }, stub))
      .rejects.toThrow(new NothingToSummarizeError('There are no earlier messages to summarize yet.'))
    await expect(run({ messageHistory: [] }, stub)).rejects.toBeInstanceOf(NothingToSummarizeError)
    expect(stub.calls).toEqual([])
  })

  it('resets the auto-summarize cadence', async () => {
    const counter = countsBy((_model, texts) => texts.map(() => 2))
    const send = (messageHistory: Entry[], cachedSummary: unknown) => applyContextTrimming({
      model: 'test-model',
      systemPrompt: 'system',
      messageHistory,
      userMessage: null,
      contextLimit: 10_000,
      strategy: 'summarize',
      summarizeEveryNMessages: 3,
      cachedSummary,
    }, { summarize: summarizer(() => summaryJson('auto')), counter })

    const thirdTurn = history(3, false)
    expect((await send(thirdTurn, null)).generated_summary).not.toBeNull()

    // A manual summary after the 2nd exchange.
    const manual = (await run({ messageHistory: history(2) }, stubSummarizer(null, 'manual'))).generated_summary
    expect(manual.message_ids).toEqual(['m1', 'm2'])

    const third = await send(thirdTurn, manual)
    expect(third.generated_summary).toBeNull()
    expect(third.summary_used).toBe(true)

    const fourth = await send(history(4, false), manual)
    expect(fourth.generated_summary).not.toBeNull()
  })

  /** Greeting + two exchanges, every message ~tokensPerMessage tokens at 4 chars/token. */
  function longMessageChat(tokensPerMessage: number): Entry[] {
    const body = (tag: string) => `${tag} ${'word '.repeat(Math.floor((tokensPerMessage * 4) / 5))}`
    return [
      { id: 'g', role: 'assistant', content: body('GREETING') },
      { id: 'u1', role: 'user', content: body('USER-ONE') },
      { id: 'b1', role: 'assistant', content: body('BOT-ONE') },
      { id: 'u2', role: 'user', content: body('USER-TWO') },
      { id: 'b2', role: 'assistant', content: body('BOT-TWO') },
    ]
  }

  for (const summaryWindow of [200_000, 40_000]) {
    it(`folds in every huge message before the latest user turn (window ${summaryWindow})`, async () => {
      const prompts: string[] = []
      const call = summarizer((request, n) => {
        prompts.push(userPrompt(request))
        return summaryJson(`s${n}`)
      })
      const result = await run(
        { messageHistory: longMessageChat(18_000) },
        undefined,
        { summarize: call, counter: withSingleLengthCount(), facts: factsWith({ contextLength: summaryWindow }) },
      )
      expect(result.generated_summary.message_ids).toEqual(['g', 'u1', 'b1'])
      expect(result.summarized_count).toBe(3)
      expect(result.unsummarized_count).toBe(0)
      const sent = prompts.join('\n')
      for (const tag of ['GREETING', 'USER-ONE', 'BOT-ONE']) expect(sent).toContain(tag)
      for (const tag of ['USER-TWO', 'BOT-TWO']) expect(sent).not.toContain(tag)
      if (summaryWindow < 60_000) expect(prompts.length).toBeGreaterThan(1)
    })
  }
})

describe('summarize now through the injected call', () => {
  it('passes the same dependencies to every pass', async () => {
    const stub = stubSummarizer(4)
    const call = summarizer(() => summaryJson('unused'))
    await run({ messageHistory: history(4) }, stub, { summarize: call })
    expect(stub.calls).toHaveLength(2)
    expect(stub.calls.every((c) => c.deps.summarize === call)).toBe(true)
  })

  it('reaches the model call with the summary model', async () => {
    const call = summarizer(() => summaryJson('s'))
    const result = await run({ messageHistory: history(3), summaryModel: 'sum-model' }, undefined, { summarize: call })
    expect(result.generated_summary).toEqual({ text: 's', message_ids: ['m1', 'm2', 'm3', 'm4'] })
    expect(call.calls).toHaveLength(1)
    expect(call.calls[0]?.model).toBe('sum-model')
  })

  for (const [label, refusal] of [
    ['balance-402', new BillingRefusal(402, 'Insufficient balance')],
    ['reconnect', new BillingRefusal(401, 'reconnect')],
  ] as const) {
    it(`propagates a pass-through refusal (${label})`, async () => {
      const call = summarizer(() => {
        throw refusal
      })
      await expect(run({ messageHistory: history(3) }, undefined, { summarize: call, isPassThroughError: isBillingRefusal }))
        .rejects.toBe(refusal)
      expect(call.calls).toHaveLength(1)
    })
  }

  it('propagates a refusal on a later pass', async () => {
    const seen: Entry[][] = []
    const refusal = new BillingRefusal(402, 'Insufficient balance')
    const impl: SummarizeMessagesImpl = async (messages) => {
      seen.push([...messages])
      if (seen.length === 1) return ['partial', messages.slice(0, 2)]
      throw refusal
    }
    await expect(run({ messageHistory: history(4) }, impl)).rejects.toBe(refusal)
    expect(seen).toHaveLength(2)
  })
})
