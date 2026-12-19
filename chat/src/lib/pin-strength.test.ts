import { beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_PIN_KDF } from './pin-kdf'
import {
  assessPinStrength,
  ATTACKER_GUESSES_PER_SECOND,
  FAIR_SECONDS,
  formatCrackTime,
  loadPinStrengthEstimator,
  offlineGuessesPerSecond,
  RECOMMENDED_PIN_LENGTH,
  STRONG_SECONDS,
  type PinGuessEstimator,
} from './pin-strength'

let estimator: PinGuessEstimator
const assess = (pin: string, userInputs?: string[]) => assessPinStrength(pin, estimator, { userInputs })

beforeAll(async () => {
  estimator = await loadPinStrengthEstimator()
}, 20_000)

describe('assessPinStrength', () => {
  it('says nothing for an empty PIN beyond the recommendation', () => {
    const result = assess('')
    expect(result.level).toBe('empty')
    expect(result.warning).toBeNull()
    expect(result.hint).toContain(`${RECOMMENDED_PIN_LENGTH} or more characters`)
  })

  it('warns that a 4-digit PIN can be guessed quickly, and recommends 8+ characters or a passphrase', () => {
    const result = assess('4821')
    expect(result.level).toBe('weak')
    expect(result.label).toBe('Weak')
    expect(result.warning).toMatch(/A 4-digit PIN has only 10,000 possibilities/)
    expect(result.warning).toMatch(/guess it quickly/)
    expect(result.warning).toMatch(/8 or more characters, or a passphrase/)
    // Non-blocking: the advice says the choice stays the user's.
    expect(result.hint).toMatch(/choice is yours/)
  })

  it('warns about any PIN shorter than the recommendation', () => {
    expect(assess('482195').warning).toMatch(/6-digit PIN has only 1,000,000 possibilities/)
    expect(assess('tqzm').warning).toMatch(/PIN this short can be guessed quickly/)
    expect(assess('w7k!q2').level).toBe('weak')
  })

  it('flags common, repeated and sequential PINs whatever their length', () => {
    for (const pin of ['1234', '0000', '12345678', 'password', 'abcdefgh', '98765432', 'zzzzzzzzzz', 'P@ssw0rd', 'password1', 'qwerty123']) {
      const result = assess(pin)
      expect(result.level, pin).toBe('weak')
      expect(result.warning, pin).toMatch(/first an attacker would try/)
    }
  })

  // A length × charset meter would rate these Strong.
  it('never rates dictionary-based passwords Strong, and warns about them', () => {
    for (const pin of [
      'Password123!', 'Summer2024!', 'P@ssw0rd', 'abcd1234!', 'password1', 'qwerty123', 'iloveyou2',
      'monkey12', '1234', '19901231', 'aaaa1111', 'Sunflower42!', 'Tr0ub4dor&3', 'chutes2024', 'Chutes2026!',
    ]) {
      const result = assess(pin)
      expect(result.level, pin).toBe('weak')
      expect(result.warning, pin).not.toBeNull()
      expect(result.hint, pin).toMatch(/choice is yours/)
    }
  })

  it('treats the username as something an attacker knows', () => {
    const name = 'zarathustra-quill'
    expect(assess(`${name}2024`).level).not.toBe('weak')
    expect(assess(`${name}2024`, [name]).level).toBe('weak')
  })

  it('warns about long but quickly guessed PINs too', () => {
    const result = assess('48213957')
    expect(result.level).toBe('weak')
    expect(result.warning).toMatch(/could guess this PIN in/)
  })

  it('rates random strings by length, and passphrases Strong', () => {
    expect(assess('x7Qp2mVt9Lr4').level).toBe('fair')
    expect(assess('x7Qp2mVt9Lr4').hint).toMatch(/would need about \d+ months? to guess it/)
    expect(assess('x7Qp2mVt9Lr4wZ8kN3').level).toBe('strong')
    for (const phrase of ['correct horse battery staple', 'velvet anchor gravel plume', 'harbor quilt mango ember']) {
      expect(assess(phrase), phrase).toMatchObject({ level: 'strong', warning: null })
    }
  })

  it('is provisional until the dictionaries load, except for short PINs', () => {
    expect(assessPinStrength('correct horse battery staple', null)).toMatchObject({ level: 'empty', label: 'Checking…', pending: true, warning: null })
    expect(assessPinStrength('4821', null)).toMatchObject({ level: 'weak', label: 'Weak', pending: true })
    expect(assessPinStrength('4821', null).warning).toMatch(/4-digit PIN has only 10,000 possibilities/)
  })
})

describe('the offline cost model', () => {
  it('uses the Argon2id parameters: slower guesses mean longer cracking times', () => {
    expect(offlineGuessesPerSecond(DEFAULT_PIN_KDF)).toBe(ATTACKER_GUESSES_PER_SECOND)
    expect(offlineGuessesPerSecond({ ...DEFAULT_PIN_KDF, m: DEFAULT_PIN_KDF.m * 2 })).toBe(ATTACKER_GUESSES_PER_SECOND / 2)
    expect(offlineGuessesPerSecond({ ...DEFAULT_PIN_KDF, t: DEFAULT_PIN_KDF.t * 3 })).toBeCloseTo(ATTACKER_GUESSES_PER_SECOND / 3)
    // A guess costs the same whatever the lane count: p doesn't change the work.
    expect(offlineGuessesPerSecond({ ...DEFAULT_PIN_KDF, p: 4 })).toBe(ATTACKER_GUESSES_PER_SECOND)
    // A much cheaper KDF drops a Fair PIN to Weak.
    const cheap = { ...DEFAULT_PIN_KDF, m: 1024, t: 1 }
    expect(assessPinStrength('x7Qp2mVt9Lr4', estimator, { kdf: cheap }).level).toBe('weak')
  })

  it('keeps Strong for at least a century offline and Fair for at least a month', () => {
    expect(STRONG_SECONDS).toBeGreaterThanOrEqual(100 * 365 * 24 * 3600)
    expect(FAIR_SECONDS).toBe(30 * 24 * 3600)
  })

  it('formats durations', () => {
    expect(formatCrackTime(5)).toBe('under a minute')
    expect(formatCrackTime(60)).toBe('about 1 minute')
    expect(formatCrackTime(3 * 3600)).toBe('about 3 hours')
    expect(formatCrackTime(5 * 86400)).toBe('about 5 days')
    expect(formatCrackTime(120 * 86400)).toBe('about 4 months')
    expect(formatCrackTime(20 * 365.25 * 86400)).toBe('about 20 years')
    expect(formatCrackTime(1e12)).toBe('centuries')
  })
})
