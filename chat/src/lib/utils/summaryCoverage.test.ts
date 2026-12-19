import { describe, expect, it } from 'vitest'
import { summaryPrefixCoverage } from './summaryCoverage'

describe('summaryPrefixCoverage', () => {
  it('counts the leading run a summary covers', () => {
    // Greeting + two exchanges; Summarize now folds g, u1, b1 (3 of 5).
    expect(summaryPrefixCoverage(['g', 'u1', 'b1', 'u2', 'b2'], ['g', 'u1', 'b1'])).toBe(3)
  })

  it('is 0 without a summary', () => {
    expect(summaryPrefixCoverage(['a', 'b'], undefined)).toBe(0)
    expect(summaryPrefixCoverage(['a', 'b'], [])).toBe(0)
  })

  it('is 0 when the covered ids are not a prefix (another branch)', () => {
    expect(summaryPrefixCoverage(['a', 'b', 'c', 'd'], ['a', 'x', 'c'])).toBe(0)
    expect(summaryPrefixCoverage(['a', 'b', 'c'], ['b', 'c'])).toBe(0)
  })

  it('ignores summary ids the history does not show', () => {
    expect(summaryPrefixCoverage(['a', 'c', 'd'], ['a', 'hidden', 'c'])).toBe(2)
  })
})
