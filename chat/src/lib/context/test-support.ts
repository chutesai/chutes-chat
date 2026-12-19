/**
 * Test doubles for the context code (used by the *.test.ts files here): token
 * counters and summarizer stubs.
 */

import { heuristicTokenCounter, type TokenCounter } from './tokens'
import type { Entry, ModelFacts, SummaryAnswer, SummaryCall, SummaryRequest } from './types'
import { modelFactsFrom } from './types'

type Batch = readonly unknown[] | null
type BatchFn = (model: string, texts: string[]) => Batch

export interface RecordingCounter extends TokenCounter {
  texts: string[][]
}

/** A counter whose batch calls each take the next item (a list, or a function of the texts). */
export function countsSequence(...items: Array<Batch | BatchFn>): RecordingCounter {
  const queue = [...items]
  const texts: string[][] = []
  return {
    texts,
    batch(model, batchTexts) {
      texts.push([...batchTexts])
      if (!queue.length) throw new Error('token counter called more times than expected')
      const item = queue.shift() as Batch | BatchFn
      return typeof item === 'function' ? item(model, batchTexts) : item
    },
    single: heuristicTokenCounter.single,
  }
}

/** The same list every call. */
export function countsAlways(list: readonly unknown[]): RecordingCounter {
  return countsBy(() => list)
}

/** A function of the texts for every call. */
export function countsBy(fn: BatchFn): RecordingCounter {
  const texts: string[][] = []
  return {
    texts,
    batch(model, batchTexts) {
      texts.push([...batchTexts])
      return fn(model, batchTexts)
    },
    single: heuristicTokenCounter.single,
  }
}

/** A counter whose single counts are `len(text) // 4`. */
export function withSingleLengthCount(counter: TokenCounter = heuristicTokenCounter): TokenCounter {
  return { batch: counter.batch, single: (_model, text) => Math.floor(text.length / 4) }
}

/** A structured summary answer: `{"summary": text, "key_entities": [], "open_threads": []}` as JSON. */
export function summaryJson(text = 'summary text'): string {
  return JSON.stringify({ summary: text, key_entities: [], open_threads: [] })
}

export interface RecordingSummarizer extends SummaryCall {
  calls: SummaryRequest[]
  signals: Array<AbortSignal | undefined>
}

/** A stubbed summarizer: `respond` gets the request and the 1-based call number. */
export function summarizer(
  respond: (request: SummaryRequest, call: number, signal?: AbortSignal) => string | SummaryAnswer | Promise<string | SummaryAnswer>,
): RecordingSummarizer {
  const calls: SummaryRequest[] = []
  const signals: Array<AbortSignal | undefined> = []
  const fn = (async (request: SummaryRequest, signal?: AbortSignal) => {
    calls.push(request)
    signals.push(signal)
    return respond(request, calls.length, signal)
  }) as RecordingSummarizer
  fn.calls = calls
  fn.signals = signals
  return fn
}

/** A summarizer that must not be called. */
export const unexpectedSummarizer: SummaryCall = async () => {
  throw new Error('unexpected summarizer call')
}

/** A summarizer that never answers; it settles only when its signal aborts. */
export function hangingSummarizer(): RecordingSummarizer & { closed: boolean[] } {
  const closed: boolean[] = []
  const fn = summarizer((_request, _call, signal) => new Promise<string>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      closed.push(true)
      reject(signal.reason)
    }, { once: true })
  })) as RecordingSummarizer & { closed: boolean[] }
  fn.closed = closed
  return fn
}

/** The text of a request's user prompt (`messages[1].content`). */
export function userPrompt(request: SummaryRequest | undefined): string {
  return (request?.messages[1]?.content as string) ?? ''
}

export function systemPromptOf(request: SummaryRequest | undefined): string {
  return (request?.messages[0]?.content as string) ?? ''
}

/** A billing refusal stand-in, for the pass-through error path. */
export class BillingRefusal extends Error {
  readonly status: number

  constructor(status: number, message = 'refused') {
    super(message)
    this.name = 'BillingRefusal'
    this.status = status
  }
}

export const isBillingRefusal = (error: unknown): boolean => error instanceof BillingRefusal

/** Facts for every model: the unknown-model guess, with `overrides`. */
export function factsWith(overrides: Partial<ModelFacts> = {}): (model: string) => ModelFacts {
  return () => ({ ...modelFactsFrom(undefined), ...overrides })
}

export function ids(messages: readonly Entry[]): unknown[] {
  return messages.map((message) => message.id)
}

/** Python's `text.split()` word count. */
export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}
