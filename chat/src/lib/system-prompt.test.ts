import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from './system-prompt'

describe('composeSystemPrompt', () => {
  it('puts the custom instructions first, then the chat system prompt', () => {
    expect(composeSystemPrompt({
      customInstructions: 'Answer in British English.',
      chatSystemPrompt: 'You are reviewing a Rust crate.',
    })).toBe('Answer in British English.\n\nYou are reviewing a Rust crate.')
  })

  it('uses whichever part is set', () => {
    expect(composeSystemPrompt({ customInstructions: 'Be terse.' })).toBe('Be terse.')
    expect(composeSystemPrompt({ chatSystemPrompt: 'Only reply in JSON.' })).toBe('Only reply in JSON.')
  })

  it('trims each part and drops blank ones', () => {
    expect(composeSystemPrompt({ customInstructions: '  Be terse.\n', chatSystemPrompt: '   ' })).toBe('Be terse.')
  })

  it('returns null when there is nothing to send', () => {
    expect(composeSystemPrompt({})).toBeNull()
    expect(composeSystemPrompt({ customInstructions: null, chatSystemPrompt: '' })).toBeNull()
  })
})
