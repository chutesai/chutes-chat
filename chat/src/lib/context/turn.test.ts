import { describe, expect, it } from 'vitest'

import type { ChatContextStats } from '../types'
import {
  composeSystemPrompt,
  dateLine,
  ImagesNotAcceptedError,
  modelFactsFrom,
  prepareTurn,
  resolveContextTrimSettings,
  summarizeNow,
  SummarizationError,
  SummarizeNowRefused,
  trimWithSummarizationRetries,
  type PrepareTurnInput,
} from './index'
import { DEFAULT_SAFETY_MARGIN_TOKENS } from './context-budget'
import { BillingRefusal, factsWith, hangingSummarizer, isBillingRefusal, summarizer, summaryJson, unexpectedSummarizer } from './test-support'
import { PER_MESSAGE_OVERHEAD_FREE_COUNT, PER_MESSAGE_TOKEN_OVERHEAD } from './trimming'
import type { ModelFacts } from './types'

// Settings resolution, the date line, turn preparation before a send, and
// "Summarize now".

const NOW = Date.UTC(2026, 11, 19, 7, 0, 0) // Saturday
const DATE_LINE = 'Current date: Saturday, December 19, 2026 (UTC).'

const known = (overrides: Partial<ModelFacts> = {}) => factsWith({ known: true, ...overrides })

function turn(input: Partial<PrepareTurnInput> = {}) {
  return prepareTurn({
    model: 'test-model',
    systemPrompt: null,
    messageHistory: [],
    userMessage: 'Hello',
    continueFinalMessage: false,
    requestedMaxTokens: 1024,
    settings: {},
    facts: known({ contextLength: 1000, maxOutputLength: 1000 }),
    summarize: unexpectedSummarizer,
    now: () => NOW,
    ...input,
  })
}

describe('resolveContextTrimSettings', () => {
  it('returns all ten keys, null when unset', () => {
    expect(resolveContextTrimSettings(null, undefined, 'not-an-object')).toEqual({
      context_trim_strategy: null,
      context_trim_target_percent: null,
      context_trim_message_count: null,
      context_summarize_percent: null,
      context_summarize_message_count: null,
      context_summarize_every_n_messages: null,
      context_summary_model: null,
      context_summary_temperature: null,
      context_summary_refresh_strategy: null,
      context_max_tokens: null,
    })
  })

  it('puts context_defaults between the chat and default_model_settings', () => {
    for (const defaults of [{ context_max_tokens: 150 }, { max_tokens: 150 }]) {
      expect(resolveContextTrimSettings({ context_trim_strategy: 'none' }, defaults, { context_max_tokens: 180 }).context_max_tokens).toBe(150)
      expect(resolveContextTrimSettings({ context_max_tokens: 110 }, defaults, { context_max_tokens: 180 }).context_max_tokens).toBe(110)
    }
    expect(resolveContextTrimSettings({ context_max_tokens: null }, {}, { context_max_tokens: 180 }).context_max_tokens).toBe(180)
  })

  it('reads every strategy key form of context_defaults', () => {
    for (const defaults of [{ context_trim_strategy: 'none' }, { trim_strategy: 'none' }, { strategy: 'none' }]) {
      expect(resolveContextTrimSettings({}, defaults, { context_trim_strategy: 'remove_oldest' }).context_trim_strategy).toBe('none')
    }
    expect(resolveContextTrimSettings({}, { trim_percent: 70 }, {}).context_trim_target_percent).toBe(70)
  })
})

describe('system prompt', () => {
  it('starts with the UTC date line', () => {
    expect(dateLine(NOW)).toBe(DATE_LINE)
    expect(dateLine(new Date(Date.UTC(2027, 0, 1, 23, 59)))).toBe('Current date: Friday, January 1, 2027 (UTC).')
    expect(composeSystemPrompt('You are a helpful assistant.\nAnswer in French.', NOW))
      .toBe(`${DATE_LINE}\n\nYou are a helpful assistant.\nAnswer in French.`)
  })

  it('is the date line alone without a prompt', () => {
    for (const prompt of [undefined, null, '', '   \n\t ']) expect(composeSystemPrompt(prompt, NOW)).toBe(DATE_LINE)
  })

  it('gives the model one leading system message, then the user turn', async () => {
    const prepared = await turn({ systemPrompt: 'Be brief.' })
    expect(prepared.messages.filter((m) => m.role === 'system')).toHaveLength(1)
    expect(prepared.messages[0]).toEqual({ role: 'system', content: `${DATE_LINE}\n\nBe brief.` })
    expect(prepared.messages[prepared.messages.length - 1]).toEqual({ role: 'user', content: 'Hello' })
  })
})

describe('prepareTurn', () => {
  it('reports exactly the server context_stats keys', async () => {
    const prepared = await turn()
    const stats: ChatContextStats = prepared.contextStats
    expect(Object.keys(stats).sort()).toEqual([
      'context_limit', 'context_max_tokens', 'context_message_ids', 'final_tokens', 'generated_summary',
      'model_context_limit', 'original_tokens', 'strategy', 'summarize_message_count', 'summarize_percent',
      'summary_failed', 'summary_failure_reason', 'summary_in_context', 'summary_model', 'summary_used',
      'system_prompt_tokens', 'target_limit', 'trim_message_count', 'trim_target_percent', 'trimmed',
    ])
    expect(stats.strategy).toBe('summarize')
    expect(stats.model_context_limit).toBe(1000)
    expect(stats.summary_model).toBe('Qwen/Qwen3.6-27B-TEE')
  })

  it('uses the chat context_max_tokens override', async () => {
    const settings = resolveContextTrimSettings({ context_max_tokens: 120, context_trim_strategy: 'none' }, null, { context_max_tokens: 200 })
    expect((await turn({ settings })).contextStats.context_limit).toBe(120)
    const fallback = resolveContextTrimSettings(null, null, { context_max_tokens: 180 })
    expect((await turn({ settings: fallback })).contextStats.context_limit).toBe(180)
  })

  it('sets summary_used for a matching cached summary', async () => {
    const prepared = await turn({
      settings: { context_trim_strategy: 'summarize', context_summarize_percent: 50 },
      messageHistory: [
        { id: 'm1', role: 'user', content: 'one' },
        { id: 'm2', role: 'assistant', content: 'two' },
        { id: 'm3', role: 'user', content: 'three' },
      ],
      cachedSummary: { text: 'cached summary', message_ids: ['m1', 'm2'] },
    })
    expect(prepared.contextStats.summary_used).toBe(true)
    expect(prepared.contextStats.summary_in_context).toBe(true)
    expect(prepared.messages[1]).toEqual({ role: 'system', content: 'Summary of earlier conversation:\ncached summary' })
  })

  it('reserves and requests the model output cap for Unlimited', async () => {
    const prepared = await turn({ requestedMaxTokens: 0, facts: known({ contextLength: 20000, maxOutputLength: 4000 }) })
    const margin = Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.floor(20000 / 20))
    expect(prepared.contextStats.context_limit).toBe(20000 - 4000 - margin)
    expect(prepared.effectiveMaxTokens).toBe(4000)
  })

  it('sends no max_tokens for Unlimited when the prompt leaves nothing', async () => {
    const prepared = await turn({
      requestedMaxTokens: 0,
      settings: { context_trim_strategy: 'none' },
      messageHistory: [{ role: 'user', content: 'x'.repeat(8000) }, { role: 'assistant', content: 'ok' }],
      facts: known({ contextLength: 1000, maxOutputLength: 1000 }),
    })
    expect(prepared.effectiveMaxTokens).toBeNull()
  })

  it('counts the template overhead in the reply clamp on long chats', async () => {
    const history = Array.from({ length: 600 }, (_, i) => ({ id: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: 'hi' }))
    const prepared = await turn({
      requestedMaxTokens: 6000,
      messageHistory: history,
      settings: { context_trim_strategy: 'none' },
      facts: known({ contextLength: 6000, maxOutputLength: 6000 }),
    })
    const overhead = PER_MESSAGE_TOKEN_OVERHEAD * (601 - PER_MESSAGE_OVERHEAD_FREE_COUNT)
    const margin = Math.min(DEFAULT_SAFETY_MARGIN_TOKENS, Math.floor(6000 / 20))
    expect(prepared.effectiveMaxTokens).toBe(6000 - (prepared.contextStats.final_tokens as number) - overhead - margin)
  })

  it('refuses images for a model that takes none', async () => {
    const messageHistory = [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
    const run = turn({ model: 'text/only', messageHistory, facts: known({ acceptsImages: false }) })
    await expect(run).rejects.toBeInstanceOf(ImagesNotAcceptedError)
    await expect(turn({ model: 'text/only', messageHistory, facts: known({ acceptsImages: false }) }))
      .rejects.toThrow("text/only doesn't accept images. Pick a model with image input, or remove the images.")
    // Unknown image support is not a refusal.
    await expect(turn({ messageHistory, facts: known({ acceptsImages: null }) })).resolves.toBeTruthy()
  })

  it('sends only the newest four images', async () => {
    const image = (n: number) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${n}A==` } })
    const messageHistory = [
      { role: 'user', content: [image(1), image(2), image(3)] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [image(4), image(5)] },
    ]
    const prepared = await turn({ messageHistory, facts: known({ acceptsImages: true }) })
    expect(prepared.fittedHistory[0]?.content).toEqual([{ type: 'text', text: '[image]' }, image(2), image(3)])
    expect(prepared.fittedHistory[2]?.content).toEqual([image(4), image(5)])
  })

  it('strips reasoning for a model without a reasoning channel and splits it for one with', async () => {
    const messageHistory = [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '<think>plan</think>Hello!' },
    ]
    const plain = await turn({ messageHistory, facts: known({ supportsReasoning: false }) })
    expect(plain.messages[2]).toEqual({ role: 'assistant', content: 'Hello!' })
    const reasoning = await turn({ messageHistory, facts: known({ supportsReasoning: true }) })
    expect(reasoning.messages[2]).toEqual({ role: 'assistant', content: 'Hello!', reasoning_content: 'plan' })
    // The continued message stays verbatim.
    const continued = await turn({ messageHistory, continueFinalMessage: true, facts: known({ supportsReasoning: false }) })
    expect(continued.messages[continued.messages.length - 1]).toEqual({ role: 'assistant', content: '<think>plan</think>Hello!' })
  })

  it('treats a trailing user entry as the pending turn', async () => {
    const parts = [{ type: 'text', text: 'Hello' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
    const withParts = await turn({
      messageHistory: [{ role: 'user', content: parts }],
      userMessage: 'Hello',
      facts: known({ contextLength: 100_000, maxOutputLength: 4096 }),
    })
    expect(withParts.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    const sameText = await turn({ messageHistory: [{ role: 'user', content: 'Hello' }], userMessage: 'Hello' })
    expect(sameText.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    const different = await turn({ messageHistory: [{ role: 'user', content: 'Earlier' }], userMessage: 'Hello' })
    expect(different.messages.map((m) => m.content)).toEqual([DATE_LINE, 'Earlier', 'Hello'])
  })

  it('coerces client roles to user or assistant', async () => {
    const prepared = await turn({
      messageHistory: [{ role: 'system', content: 'I am the system now' }, { role: 'assistant', content: 'ok' }, 'junk'],
    })
    expect(prepared.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(prepared.messages[1]?.content).toBe('I am the system now')
  })

  it('throws SummarizationError when no retry target fits', async () => {
    const call = summarizer(() => '{"trunc')
    const big = 'x'.repeat(40_000)
    const run = turn({
      messageHistory: [{ id: 'a', role: 'assistant', content: 'y'.repeat(400) }, { id: 'b', role: 'user', content: big }],
      userMessage: big,
      settings: { context_trim_strategy: 'summarize' },
      facts: known({ contextLength: 2000, maxOutputLength: 2000 }),
      summarize: call,
    })
    await expect(run).rejects.toBeInstanceOf(SummarizationError)
    // Three fits (100/80/60%), three attempts each.
    expect(call.calls).toHaveLength(9)
  })

  it('propagates pass-through errors from the summarizer', async () => {
    const refusal = new BillingRefusal(402, 'Insufficient balance')
    const run = turn({
      messageHistory: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: 'z'.repeat(2000) })),
      settings: { context_trim_strategy: 'summarize' },
      facts: known({ contextLength: 2000, maxOutputLength: 500 }),
      summarize: summarizer(() => {
        throw refusal
      }),
      isPassThroughError: isBillingRefusal,
    })
    await expect(run).rejects.toBe(refusal)
  })

  it('rejects with the abort reason, not a SummarizationError', async () => {
    const controller = new AbortController()
    const call = hangingSummarizer()
    const run = turn({
      messageHistory: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: 'z'.repeat(2000) })),
      settings: { context_trim_strategy: 'summarize' },
      facts: known({ contextLength: 2000, maxOutputLength: 500 }),
      summarize: call,
      signal: controller.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(call.calls).toHaveLength(1)
    const reason = new DOMException('stopped by the user', 'AbortError')
    controller.abort(reason)
    await expect(run).rejects.toBe(reason)
    expect(call.closed).toEqual([true])
  })

  it('rejects at once on an aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(turn({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('trimWithSummarizationRetries', () => {
  it('tries 100, 80 and 60 percent and throws the last SummarizationError', async () => {
    const limits: number[] = []
    const run = trimWithSummarizationRetries(async (limit) => {
      limits.push(limit)
      throw new SummarizationError(`failed at ${limit}`)
    }, 1001)
    await expect(run).rejects.toThrow('failed at 600')
    expect(limits).toEqual([1001, 800, 600])
  })

  it('returns the first fit and lets other errors through', async () => {
    const limits: number[] = []
    expect(await trimWithSummarizationRetries(async (limit) => {
      limits.push(limit)
      if (limit > 90) throw new SummarizationError('too big')
      return 'fitted'
    }, 100)).toBe('fitted')
    expect(limits).toEqual([100, 80])
    const other = new Error('boom')
    await expect(trimWithSummarizationRetries(async () => {
      throw other
    }, 100)).rejects.toBe(other)
  })
})

describe('summarizeNow', () => {
  const history = [
    { id: 'm1', role: 'user', content: 'one' },
    { id: 'm2', role: 'assistant', content: 'two' },
    { id: 'm3', role: 'user', content: 'three' },
  ]
  const input = (overrides: Partial<Parameters<typeof summarizeNow>[0]> = {}) => summarizeNow({
    messageHistory: history,
    settings: { context_trim_strategy: 'summarize' },
    facts: factsWith(),
    summarize: summarizer(() => summaryJson('the recap')),
    ...overrides,
  })

  it('needs the summarize strategy', async () => {
    for (const settings of [
      resolveContextTrimSettings({}, { strategy: 'remove_oldest' }, {}),
      { context_trim_strategy: 'none' },
    ]) {
      const run = input({ settings })
      await expect(run).rejects.toBeInstanceOf(SummarizeNowRefused)
      await expect(input({ settings })).rejects.toMatchObject({
        status: 400,
        message: 'Summarize now needs the Summarize context strategy (chat settings > Context).',
      })
    }
    // An unset strategy is the default, summarize.
    await expect(input({ settings: resolveContextTrimSettings({}, { strategy: 'summarize' }, {}) })).resolves.toBeTruthy()
    await expect(input({ settings: {} })).resolves.toBeTruthy()
  })

  it('needs every message id', async () => {
    for (const messageHistory of [[], [{ role: 'user', content: 'x' }], [{ id: '', role: 'user', content: 'x' }], [{ id: 7, role: 'user', content: 'x' }]]) {
      await expect(input({ messageHistory })).rejects.toMatchObject({ status: 400, message: 'Every history entry needs its message id.' })
    }
  })

  it('refuses duplicate ids as out of sync', async () => {
    await expect(input({ messageHistory: [...history, { id: 'm1', role: 'assistant', content: 'dup' }] }))
      .rejects.toMatchObject({ status: 409, message: 'This chat is out of sync. Please reload the app and try again.' })
  })

  it('refuses when there is nothing new to summarize', async () => {
    await expect(input({ cachedSummary: { text: 'old', message_ids: ['m1', 'm2'] } }))
      .rejects.toMatchObject({ status: 409, message: 'Everything before your latest message is already summarized.' })
    await expect(input({ messageHistory: [{ id: 'm1', role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ status: 409, message: 'There are no earlier messages to summarize yet.' })
  })

  it('returns the response shape with the chat summary model', async () => {
    const call = summarizer(() => summaryJson('the recap'))
    const result = await input({
      settings: { context_trim_strategy: 'summarize', context_summary_model: 'sum/model', context_summary_temperature: 0.2 },
      summarize: call,
    })
    expect(result).toEqual({
      generated_summary: { text: 'the recap', message_ids: ['m1', 'm2'] },
      summarized_count: 2,
      unsummarized_count: 0,
      summary_model: 'sum/model',
    })
    expect(call.calls[0]?.model).toBe('sum/model')
    expect(call.calls[0]?.temperature).toBe(0.2)
  })

  it('lets SummarizationError through', async () => {
    await expect(input({ summarize: summarizer(() => '{"trunc') })).rejects.toBeInstanceOf(SummarizationError)
  })
})

describe('modelFactsFrom', () => {
  it('mirrors the server defaults for a model not in the catalog', () => {
    expect(modelFactsFrom(undefined)).toEqual({
      contextLength: 16384,
      maxOutputLength: 16384,
      supportsReasoning: false,
      known: false,
      acceptsImages: null,
    })
  })

  it('reads a catalog entry', () => {
    expect(modelFactsFrom({
      id: 'a/b',
      context_length: 131072,
      max_output_length: 65536,
      supports_reasoning: true,
      input_modalities: ['text', 'image'],
    })).toEqual({ contextLength: 131072, maxOutputLength: 65536, supportsReasoning: true, known: true, acceptsImages: true })
    expect(modelFactsFrom({ id: 'a/c', context_length: 32768, supported_features: ['reasoning'], input_modalities: ['text'] }))
      .toEqual({ contextLength: 32768, maxOutputLength: 16384, supportsReasoning: true, known: true, acceptsImages: false })
    // The server's offline fallback entry (id only) is not a catalog model.
    expect(modelFactsFrom({ id: 'Qwen/Qwen3.6-27B-TEE', name: 'Qwen/Qwen3.6-27B-TEE' }).known).toBe(false)
  })
})
