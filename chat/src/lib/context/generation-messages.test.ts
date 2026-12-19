import { describe, expect, it } from 'vitest'

import {
  buildGenerationMessages,
  normalizeSystemMessages,
  stripReasoningFromHistory,
} from './generation-messages'
import type { Entry } from './types'

const build = (input: Partial<Parameters<typeof buildGenerationMessages>[0]>) => buildGenerationMessages({
  systemPrompt: 'System prompt',
  messageHistory: [],
  postHistoryInstructions: null,
  userMessage: null,
  ...input,
})

describe('buildGenerationMessages', () => {
  it('orders system, history, post-history, user', () => {
    expect(build({
      messageHistory: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi there' }],
      postHistoryInstructions: 'Post-history instruction',
      userMessage: 'New message',
    })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
      { role: 'system', content: 'Post-history instruction' },
      { role: 'user', content: 'New message' },
    ])
  })

  it('works without post-history instructions', () => {
    expect(build({ messageHistory: [{ role: 'user', content: 'Hello' }], userMessage: 'New message' })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
      { role: 'user', content: 'New message' },
    ])
  })

  it('inserts post-history before the last user turn on a continue', () => {
    expect(build({
      messageHistory: [
        { role: 'user', content: 'First' },
        { role: 'assistant', content: 'Response' },
        { role: 'user', content: 'Continue this' },
      ],
      postHistoryInstructions: 'Post-history instruction',
    })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Response' },
      { role: 'system', content: 'Post-history instruction' },
      { role: 'user', content: 'Continue this' },
    ])
  })

  it('continues with no history', () => {
    expect(build({ postHistoryInstructions: 'Post-history instruction' })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'system', content: 'Post-history instruction' },
    ])
  })

  it('handles an empty history with post-history', () => {
    expect(build({ postHistoryInstructions: 'Post-history instruction', userMessage: 'Hello' })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'system', content: 'Post-history instruction' },
      { role: 'user', content: 'Hello' },
    ])
  })

  it('treats a null history as empty', () => {
    expect(build({ messageHistory: null, userMessage: 'Hello' })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
    ])
  })

  it('appends post-history normally without a trailing user turn', () => {
    expect(build({
      messageHistory: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Response' }],
      postHistoryInstructions: 'Post-history instruction',
    })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Response' },
      { role: 'system', content: 'Post-history instruction' },
    ])
  })

  it('keeps the continued assistant message final with post-history', () => {
    const result = build({
      messageHistory: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Being continued' }],
      postHistoryInstructions: 'PHI',
      continueFinalMessage: true,
    })
    expect(result).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
      { role: 'system', content: 'PHI' },
      { role: 'assistant', content: 'Being continued' },
    ])
    expect(result[result.length - 1]?.role).toBe('assistant')
  })

  it('leaves a continue without post-history unchanged', () => {
    const result = build({
      messageHistory: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Being continued' }],
      continueFinalMessage: true,
    })
    expect(result[result.length - 1]).toEqual({ role: 'assistant', content: 'Being continued' })
  })

  it('keeps post-history after a trailing assistant message without continue', () => {
    const result = build({
      messageHistory: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Reply' }],
      postHistoryInstructions: 'PHI',
    })
    expect(result[result.length - 1]).toEqual({ role: 'system', content: 'PHI' })
  })

  it('coerces exotic history roles to user', () => {
    const result = build({
      messageHistory: [
        { role: 'developer', content: 'injected' },
        { role: 'tool', content: 'also injected' },
        { role: 'assistant', content: 'fine' },
      ],
      userMessage: 'hi',
    })
    expect(result.map((entry) => entry.role)).toEqual(['system', 'user', 'user', 'assistant', 'user'])
    expect(result[1]?.content).toBe('injected')
  })

  it('passes a trimmer-inserted system summary through', () => {
    const result = build({
      messageHistory: [
        { role: 'system', content: 'Summary of earlier conversation:\n...' },
        { role: 'user', content: 'Hello' },
      ],
    })
    expect(result[1]?.role).toBe('system')
  })

  it('drops non-object history entries', () => {
    expect(build({ messageHistory: ['garbage', { role: 'user', content: 'Hello' }] })).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
    ])
  })
})

const historyAfterSplit = (history: Entry[], continueFinalMessage = false) => buildGenerationMessages({
  systemPrompt: 'S',
  messageHistory: history,
  postHistoryInstructions: null,
  userMessage: null,
  splitReasoning: true,
  continueFinalMessage,
}).slice(1)

describe('split reasoning', () => {
  it('moves the leading think block into reasoning_content', () => {
    const history = historyAfterSplit([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '<think>plan the reply</think>\n\nHello!' },
    ])
    expect(history[1]).toEqual({ role: 'assistant', content: 'Hello!', reasoning_content: 'plan the reply' })
  })

  it('drops a stray second think tag', () => {
    expect(historyAfterSplit([{ role: 'assistant', content: '<think>R</think><think>The answer.' }])[0]).toEqual({
      role: 'assistant', content: 'The answer.', reasoning_content: 'R',
    })
  })

  it('drops reasoning cut off after the answer', () => {
    expect(historyAfterSplit([{ role: 'assistant', content: '<think>R</think>Answer.<think>second thought cut' }])[0]).toEqual({
      role: 'assistant', content: 'Answer.', reasoning_content: 'R',
    })
  })

  it('leaves user and plain turns alone', () => {
    const original = [
      { role: 'user', content: '<think>user typed tags</think>hi' },
      { role: 'assistant', content: 'plain reply' },
      { role: 'assistant', content: 'Hello <think>mid-reply tags</think> there' },
    ]
    expect(historyAfterSplit(original.map((entry) => ({ ...entry })))).toEqual(original)
  })

  it('sends reasoning-only turns as structured reasoning', () => {
    expect(historyAfterSplit([
      { id: 'm1', role: 'assistant', content: '<think>The user greets Mira. *waves* Evening!</think>' },
      { role: 'assistant', content: '  <think>stream cut mid-thou' },
      { role: 'assistant', content: '<think></think>' },
    ])).toEqual([
      { id: 'm1', role: 'assistant', content: '', reasoning_content: 'The user greets Mira. *waves* Evening!' },
      { role: 'assistant', content: '', reasoning_content: 'stream cut mid-thou' },
      { role: 'assistant', content: '' },
    ])
  })

  it('keeps a continued reasoning-only turn verbatim', () => {
    expect(historyAfterSplit([{ role: 'assistant', content: '<think>still thinking' }], true)).toEqual([
      { role: 'assistant', content: '<think>still thinking' },
    ])
  })

  it('keeps the continued message verbatim', () => {
    const history = historyAfterSplit([
      { role: 'assistant', content: '<think>a</think>first' },
      { role: 'assistant', content: '<think>b</think>being continued' },
    ], true)
    expect(history[0]).toEqual({ role: 'assistant', content: 'first', reasoning_content: 'a' })
    expect(history[1]).toEqual({ role: 'assistant', content: '<think>b</think>being continued' })
  })

  it('keeps reasoning inline without split_reasoning', () => {
    const result = buildGenerationMessages({
      systemPrompt: 'S',
      messageHistory: [{ role: 'assistant', content: '<think>R</think>Hello' }],
      postHistoryInstructions: null,
      userMessage: null,
    })
    expect(result[1]).toEqual({ role: 'assistant', content: '<think>R</think>Hello' })
  })
})

describe('stripReasoningFromHistory', () => {
  it('keeps only the visible answer', () => {
    const history = [
      { role: 'user', content: '<think>user typed tags</think>hi' },
      { role: 'assistant', content: '<think>plan the reply</think>\n\nHello!' },
      { role: 'assistant', content: 'plain reply' },
      { role: 'assistant', content: '<think>only thoughts</think>' },
    ]
    expect(stripReasoningFromHistory(history)).toEqual([
      { role: 'user', content: '<think>user typed tags</think>hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'assistant', content: 'plain reply' },
      { role: 'assistant', content: '' },
    ])
    // Entries are copied, never mutated.
    expect(history[1]?.content).toBe('<think>plan the reply</think>\n\nHello!')
  })

  it('handles the malformed shapes like the client', () => {
    const cases: Record<string, string> = {
      '<think>R</think><think>The answer.': 'The answer.',
      'lost opening tag</think>The answer.': 'The answer.',
      '<think>cut off mid-reasoning': '',
      'Answer.<think>second thought cut': 'Answer.',
      '<think>a</think>One <think>b</think>two': 'One two',
    }
    for (const [content, expected] of Object.entries(cases)) {
      expect(stripReasoningFromHistory([{ id: 'm1', role: 'assistant', content }]), content).toEqual([
        { id: 'm1', role: 'assistant', content: expected },
      ])
    }
  })

  it('keeps the continued message verbatim', () => {
    expect(stripReasoningFromHistory([
      { role: 'assistant', content: '<think>a</think>first' },
      { role: 'assistant', content: '<think>b</think>being continued' },
    ], { keepFinal: true })).toEqual([
      { role: 'assistant', content: 'first' },
      { role: 'assistant', content: '<think>b</think>being continued' },
    ])
  })

  it('is linear on many unclosed tags', () => {
    const content = `answer${'<think>'.repeat(200_000)}`
    expect(stripReasoningFromHistory([{ role: 'assistant', content }])).toEqual([{ role: 'assistant', content: 'answer' }])
  })
})

describe('normalizeSystemMessages', () => {
  const assertSingleLeadingSystem = (messages: Entry[]) => {
    expect(messages.slice(1).map((m) => m.role)).not.toContain('system')
  }

  it('passes a single system message through untouched', () => {
    const messages = [{ role: 'system', content: 'SP' }, { role: 'user', content: 'hi' }]
    expect(normalizeSystemMessages(messages)).toEqual(messages)
  })

  it('leaves messages without system untouched', () => {
    const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }]
    expect(normalizeSystemMessages(messages)).toEqual(messages)
  })

  it('merges the leading run into one system message', () => {
    expect(normalizeSystemMessages([
      { role: 'system', content: 'SP' },
      { role: 'system', content: 'Summary of earlier conversation:\nstuff' },
      { role: 'user', content: 'hi' },
    ])).toEqual([
      { role: 'system', content: 'SP\n\nSummary of earlier conversation:\nstuff' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('turns a mid-conversation system message into a system note in place', () => {
    expect(normalizeSystemMessages([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'system', content: 'Stay in character.' },
      { role: 'user', content: 'c' },
    ])).toEqual([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: '[System note: Stay in character.]' },
      { role: 'user', content: 'c' },
    ])
  })

  it('turns a trailing system message into a system note', () => {
    const result = normalizeSystemMessages([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'a' },
      { role: 'system', content: 'PHI' },
    ])
    expect(result[result.length - 1]).toEqual({ role: 'user', content: '[System note: PHI]' })
    assertSingleLeadingSystem(result)
  })

  it('drops an empty non-leading system message', () => {
    const messages = [
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'a' },
      { role: 'system', content: '   ' },
    ]
    expect(normalizeSystemMessages(messages)).toEqual(messages.slice(0, 2))
  })

  it('has no leading run when the first message is not system', () => {
    expect(normalizeSystemMessages([{ role: 'user', content: 'a' }, { role: 'system', content: 'x' }])).toEqual([
      { role: 'user', content: 'a' },
      { role: 'user', content: '[System note: x]' },
    ])
  })

  it('does not mutate the input', () => {
    const messages = [
      { role: 'system', content: 'SP' },
      { role: 'system', content: 'S2' },
      { role: 'user', content: 'a' },
      { role: 'system', content: 'PHI' },
    ]
    const snapshot = messages.map((m) => ({ ...m }))
    normalizeSystemMessages(messages)
    expect(messages).toEqual(snapshot)
  })

  it('keeps extra keys on a converted entry', () => {
    const result = normalizeSystemMessages([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'a' },
      { role: 'system', content: 'note', name: 'x' },
    ])
    expect(result[result.length - 1]).toEqual({ role: 'user', content: '[System note: note]', name: 'x' })
  })

  it('normalizes the full chat payload with summary and post-history', () => {
    const built = buildGenerationMessages({
      systemPrompt: 'SP plus a long client system prompt',
      messageHistory: [
        { role: 'system', content: 'Summary of earlier conversation:\nearlier' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
      ],
      postHistoryInstructions: 'PHI',
      userMessage: null,
    })
    const result = normalizeSystemMessages(built)
    assertSingleLeadingSystem(result)
    expect(result).toEqual([
      { role: 'system', content: 'SP plus a long client system prompt\n\nSummary of earlier conversation:\nearlier' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: '[System note: PHI]' },
      { role: 'user', content: 'u2' },
    ])
  })

  it('keeps the assistant last on continue_final_message', () => {
    const built = buildGenerationMessages({
      systemPrompt: 'SP',
      messageHistory: [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'partial' }],
      postHistoryInstructions: 'PHI',
      userMessage: null,
      continueFinalMessage: true,
    })
    const result = normalizeSystemMessages(built)
    assertSingleLeadingSystem(result)
    expect(result[result.length - 1]).toEqual({ role: 'assistant', content: 'partial' })
  })
})
