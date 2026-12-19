/**
 * The stream normalizer of the E2E turn (send.ts `CompletionNormalizer`): reasoning becomes a `<think>` block and the
 * reply follows it. The delta shapes are the decrypted events of real TEE models.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { CompletionNormalizer } from './send'
import { synthesizeEvents } from './v1-stream'

function run(deltas: Array<Record<string, unknown>>, finish = 'stop'): string {
  const normalizer = new CompletionNormalizer()
  const out: string[] = []
  deltas.forEach((delta, index) => {
    out.push(...normalizer.push({ choices: [{ delta, finish_reason: index === deltas.length - 1 ? finish : null }] }))
  })
  const { closing } = normalizer.finish()
  if (closing) out.push(closing)
  return out.join('')
}

describe('CompletionNormalizer', () => {
  it('keeps the reply that starts in the last reasoning delta (Amazon-FMR/Ergo-TEE)', () => {
    const text = run([
      { role: 'assistant', content: '' },
      { reasoning: 'The user wants one word.' },
      { reasoning: ' I will respond "' },
      { content: 'hi', reasoning: 'hi".' },
    ])
    expect(text).toBe('<think>The user wants one word. I will respond "hi".</think>hi')
  })

  it('goes on with the reply after a delta that carried both', () => {
    const text = run([
      { reasoning: 'Thinking.' },
      { reasoning: ' Done.', content: 'Hello' },
      { content: ' there.' },
    ])
    expect(text).toBe('<think>Thinking. Done.</think>Hello there.')
  })

  it('drops content that only repeats the reasoning of the same delta', () => {
    const text = run([
      { reasoning: 'same', content: 'same' },
      { content: 'Reply.' },
    ])
    expect(text).toBe('<think>same</think>Reply.')
  })

  it('wraps the reasoning of a reasoning-then-reply stream in one think block', () => {
    const text = run([
      { role: 'assistant', content: '' },
      { reasoning_content: 'a' },
      { reasoning_content: '', content: null },
      { reasoning_content: 'b' },
      { content: 'Reply.' },
    ])
    expect(text).toBe('<think>ab</think>Reply.')
  })

  it('does not double the model’s own tags', () => {
    const text = run([
      { reasoning: '<think>own' },
      { reasoning: '</think>', content: 'Reply.' },
    ])
    expect(text).toBe('<think>own</think>Reply.')
  })

  it('keeps a buffered (strict mode) answer of a reasoning model: one event carries both fields', () => {
    const normalizer = new CompletionNormalizer()
    const out: string[] = []
    for (const event of synthesizeEvents({ choices: [{ message: { role: 'assistant', reasoning_content: 'R', content: 'Answer' }, finish_reason: 'stop' }] })) {
      out.push(...normalizer.push(event))
    }
    const { closing } = normalizer.finish()
    if (closing) out.push(closing)
    expect(out.join('')).toBe('<think>R</think>Answer')
  })
})
