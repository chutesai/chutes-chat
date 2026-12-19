import { describe, expect, it } from 'vitest'
import { buildMessageHistory, stripReasoningForHistory } from './message-history'
import type { Message } from '@/lib/types'

describe('stripReasoningForHistory', () => {
  it('removes complete reasoning blocks', () => {
    expect(stripReasoningForHistory('<think>plan</think>\n\nHello!')).toBe('Hello!')
    expect(stripReasoningForHistory('<THINK>plan</THINK>Hi')).toBe('Hi')
  })

  it('keeps the answer a model wrote inside a second, unclosed think tag', () => {
    expect(stripReasoningForHistory('<think>R</think><think>The answer.')).toBe('The answer.')
  })

  it('drops reasoning whose opening tag was lost', () => {
    expect(stripReasoningForHistory('R</think>The answer.')).toBe('The answer.')
  })

  it('drops reasoning that was cut off before any answer', () => {
    expect(stripReasoningForHistory('<think>half a thought')).toBe('')
  })

  it('drops reasoning cut off after an answer', () => {
    expect(stripReasoningForHistory('<think>a</think>Answer.<think>second thought cut')).toBe('Answer.')
  })

  it('locates an orphan close tag correctly next to case-expanding characters', () => {
    expect(stripReasoningForHistory('İİİ reasoning</think>Answer')).toBe('Answer')
  })

  it('leaves plain replies untouched', () => {
    expect(stripReasoningForHistory('Just a reply.')).toBe('Just a reply.')
  })
})

describe('buildMessageHistory', () => {
  const messages = [
    { id: 'u1', chatId: 'c', sender: 'user', content: '<think>user text</think>hi', timestamp: '2026-10-01T00:00:00Z' },
    { id: 'a1', chatId: 'c', sender: 'assistant', content: '<think>R</think><think>Answer', timestamp: '2026-10-01T00:00:01Z' },
  ] as Message[]

  it('strips only assistant turns, keeping their visible answer', () => {
    const history = buildMessageHistory({ messages, stripReasoning: true })
    expect(history.map(entry => entry.content)).toEqual(['<think>user text</think>hi', 'Answer'])
  })

  it('sends reasoning untouched when stripping is off', () => {
    const history = buildMessageHistory({ messages, stripReasoning: false })
    expect(history[1].content).toBe('<think>R</think><think>Answer')
  })

  it('maps senders to roles, keeps ids, and appends the pending user message', () => {
    const history = buildMessageHistory({ messages, pendingUserMessage: { id: 'u2', content: 'next' } })
    expect(history).toEqual([
      { id: 'u1', role: 'user', content: '<think>user text</think>hi' },
      { id: 'a1', role: 'assistant', content: '<think>R</think><think>Answer' },
      { id: 'u2', role: 'user', content: 'next' },
    ])
  })

  it('gives a pending message without an id an ephemeral one and skips empty pending text', () => {
    const withPending = buildMessageHistory({ pendingUserMessage: { content: 'hello' } })
    expect(withPending).toHaveLength(1)
    expect(withPending[0].id).toMatch(/^pending-user-/)
    expect(buildMessageHistory({ pendingUserMessage: { content: '' } })).toEqual([])
  })
})
