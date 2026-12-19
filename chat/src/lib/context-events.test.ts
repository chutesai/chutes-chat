import { describe, expect, it } from 'vitest'

import { buildContextEventFromStats, formatContextStatsText, isTrimOnlyContextEvent } from './context-events'

describe('context event helpers', () => {
  it('treats cached-summary reuse as a trim event', () => {
    const stats = {
      original_tokens: 100,
      final_tokens: 60,
      strategy: 'summarize',
      trimmed: true,
      summary_used: true,
      summary_in_context: true,
      generated_summary: null,
    }

    expect(buildContextEventFromStats(stats)).toEqual({
      original_tokens: 100,
      final_tokens: 60,
      summary_used: false,
      trimmed: true,
      strategy: 'summarize',
    })
    expect(formatContextStatsText(stats)).toBe(
      'Messages trimmed (100 tokens -> 60 tokens).',
    )
  })

  it('treats newly generated summaries as summary events', () => {
    const stats = {
      original_tokens: 90,
      final_tokens: 45,
      strategy: 'summarize',
      trimmed: true,
      summary_used: true,
      summary_in_context: true,
      generated_summary: {
        text: 'Summary text',
        message_ids: ['m1', 'm2'],
      },
    }

    expect(buildContextEventFromStats(stats)).toEqual({
      original_tokens: 90,
      final_tokens: 45,
      summary_used: true,
      trimmed: false,
      strategy: 'summarize',
    })
    expect(formatContextStatsText(stats)).toBe(
      'Chat messages summarized (90 tokens -> 45 tokens).',
    )
  })

  it('reports a failed summarization with a hard trim as a failure plus a trim', () => {
    const stats = {
      original_tokens: 85602,
      final_tokens: 69656,
      strategy: 'summarize',
      trimmed: true,
      summary_used: false,
      summary_in_context: false,
      generated_summary: null,
      summary_failed: true,
      summary_failure_reason: 'Context summarization failed after multiple attempts.',
    }

    expect(buildContextEventFromStats(stats)).toEqual({
      original_tokens: 85602,
      final_tokens: 69656,
      summary_used: false,
      trimmed: true,
      strategy: 'summarize',
      summary_failed: true,
    })
    expect(formatContextStatsText(stats)).toBe(
      'Summarization failed — oldest messages trimmed instead (85602 tokens -> 69656 tokens).',
    )
  })

  it('reports a failed summarization with no trim as unchanged context', () => {
    const stats = {
      original_tokens: 5000,
      final_tokens: 5000,
      strategy: 'summarize',
      trimmed: false,
      summary_used: false,
      summary_in_context: false,
      generated_summary: null,
      summary_failed: true,
    }

    const event = buildContextEventFromStats(stats)
    expect(event).toEqual({
      original_tokens: 5000,
      final_tokens: 5000,
      summary_used: false,
      trimmed: false,
      strategy: 'summarize',
      summary_failed: true,
    })
    expect(formatContextStatsText(stats)).toBe(
      'Summarization failed — context left unchanged.',
    )
  })

  it('classifies only plain trims as hideable trim notices', () => {
    const base = { original_tokens: 100, final_tokens: 60 }
    expect(isTrimOnlyContextEvent({ ...base, summary_used: false, trimmed: true })).toBe(true)
    expect(isTrimOnlyContextEvent({ ...base, summary_used: true, trimmed: false })).toBe(false)
    expect(isTrimOnlyContextEvent({ ...base, summary_used: false, trimmed: true, summary_failed: true })).toBe(false)
    expect(isTrimOnlyContextEvent(undefined)).toBe(false)
    // Cached-summary reuse is persisted as a trim, so it is hideable too.
    expect(isTrimOnlyContextEvent(buildContextEventFromStats({
      ...base, strategy: 'summarize', trimmed: true, summary_used: true, summary_in_context: true, generated_summary: null,
    }))).toBe(true)
  })
})
