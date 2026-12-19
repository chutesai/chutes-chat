/**
 * PIN strength guidance for the PIN setup screen.
 *
 * The PIN's length is the user's choice; nothing beyond the 4-character
 * minimum is ever enforced. But the PIN is the only secret protecting the
 * encrypted chats against someone who obtains the encrypted data (a database
 * copy, a stolen backup): with the server's PIN salt and verification
 * ciphertext they can try PINs offline, at their own speed. So the rating is
 * the estimated offline cracking time, and a weak PIN gets a clear,
 * non-blocking warning.
 *
 * How the time is estimated:
 * - Guesses: zxcvbn-ts (bundled, no network; its dictionaries are loaded
 *   lazily with `loadPinStrengthEstimator`). It knows common passwords,
 *   English words and names, l33t substitutions, keyboard patterns, dates,
 *   repeats and sequences, so "P@ssw0rd" or "Summer2024!" cost an attacker a
 *   handful of guesses, not 2^60. The user's Chutes username and the app's
 *   own words are added as user inputs.
 * - Cost of one guess: the PIN KDF (lib/pin-kdf.ts, Argon2id). We assume a
 *   well-funded attacker (a GPU cluster, ~50-100 current GPUs) doing
 *   ATTACKER_GUESSES_PER_SECOND = 100,000 guesses per second at the default
 *   parameters (64 MiB × 3 passes), and scale that inversely with the work
 *   per guess (memory × passes) for other parameters.
 *
 * Levels (offline time at that rate):
 * - Strong: at least 100 years. Out of reach for any attacker we can
 *   foresee, with margin for hardware getting faster.
 * - Fair: 30 days to 100 years. A determined attacker targeting this account
 *   specifically could get there.
 * - Weak: under 30 days, or shorter than RECOMMENDED_PIN_LENGTH characters.
 *   Always comes with the warning.
 * A PIN among the first PREDICTABLE_GUESSES an attacker tries (top common
 * passwords, "1234", "abcdefgh", "zzzzzzzz") gets the "first an attacker
 * would try" warning.
 */

import { DEFAULT_PIN_KDF, type PinKdfParams } from './pin-kdf'

export type PinStrengthLevel = 'empty' | 'weak' | 'fair' | 'strong'

export interface PinStrength {
  level: PinStrengthLevel
  /** "Weak" / "Fair" / "Strong"; "Checking…" while the estimator loads; empty for an empty PIN. */
  label: string
  /** A warning to show (short, predictable or quickly guessed PINs), or null. */
  warning: string | null
  /** One line of advice under the label. */
  hint: string
  /** The estimated offline cracking time ("about 4 months"), or null while unknown. */
  crackTime: string | null
  /** True while the dictionary estimator is still loading: the rating isn't final yet. */
  pending: boolean
}

/** Something that estimates how many guesses an attacker needs for a PIN (zxcvbn-ts). */
export interface PinGuessEstimator {
  guesses(pin: string, userInputs?: string[]): number
}

/** Below this many characters a PIN gets the short-PIN warning. */
export const RECOMMENDED_PIN_LENGTH = 8

/** Offline guesses per second at the default Argon2id cost (see the module header). */
export const ATTACKER_GUESSES_PER_SECOND = 100_000

/** A PIN an attacker reaches within this many guesses is "one of the first they'd try". */
export const PREDICTABLE_GUESSES = 1_000

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const YEAR = 365.25 * DAY

/** Offline time from which a PIN is Strong. */
export const STRONG_SECONDS = 100 * YEAR
/** Offline time from which a PIN is Fair. */
export const FAIR_SECONDS = 30 * DAY

/** Longest prefix the estimator looks at (its cost grows with length; longer is strong anyway). */
const MAX_ESTIMATED_LENGTH = 128

/** Words anyone attacking this app would try first. */
const APP_WORDS = ['chutes', 'chuteschat', 'chutes chat', 'chat', 'pin', 'encryption', 'password']

const RECOMMENDATION = `Use ${RECOMMENDED_PIN_LENGTH} or more characters, or a passphrase of a few words.`
const CHOICE_IS_YOURS = 'You can still use it: the choice is yours.'

/** Offline guesses per second for a KDF's parameters (inverse to memory × passes). */
export function offlineGuessesPerSecond(kdf: PinKdfParams = DEFAULT_PIN_KDF): number {
  const reference = DEFAULT_PIN_KDF.m * DEFAULT_PIN_KDF.t
  const work = Math.max(1, kdf.m) * Math.max(1, kdf.t)
  return ATTACKER_GUESSES_PER_SECOND * (reference / work)
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`

/** A rough human duration ("under a minute", "about 3 days", "centuries"). */
export function formatCrackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds >= 1000 * YEAR) return 'centuries'
  if (seconds < MINUTE) return 'under a minute'
  if (seconds < HOUR) return `about ${plural(Math.round(seconds / MINUTE), 'minute')}`
  if (seconds < DAY) return `about ${plural(Math.round(seconds / HOUR), 'hour')}`
  if (seconds < 31 * DAY) return `about ${plural(Math.round(seconds / DAY), 'day')}`
  if (seconds < YEAR) return `about ${plural(Math.max(1, Math.round(seconds / (YEAR / 12))), 'month')}`
  if (seconds < 100 * YEAR) return `about ${plural(Math.round(seconds / YEAR), 'year')}`
  return 'centuries'
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

let estimatorPromise: Promise<PinGuessEstimator> | null = null

/**
 * Load zxcvbn-ts and its dictionaries (a separate chunk, fetched on first
 * use). Resolves once; a failed load can be retried.
 */
export function loadPinStrengthEstimator(): Promise<PinGuessEstimator> {
  if (!estimatorPromise) {
    estimatorPromise = (async () => {
      const [{ ZxcvbnFactory }, common, en] = await Promise.all([
        import('@zxcvbn-ts/core'),
        import('@zxcvbn-ts/language-common'),
        import('@zxcvbn-ts/language-en'),
      ])
      const zxcvbn = new ZxcvbnFactory({
        translations: en.translations,
        graphs: common.adjacencyGraphs,
        dictionary: { ...common.dictionary, ...en.dictionary },
      })
      return {
        guesses: (pin: string, userInputs: string[] = []) =>
          zxcvbn.check(pin, [...APP_WORDS, ...userInputs.filter(Boolean)]).guesses,
      }
    })()
    estimatorPromise.catch(() => {
      estimatorPromise = null
    })
  }
  return estimatorPromise
}

function shortWarning(pin: string, length: number): string {
  return /^[0-9]+$/.test(pin)
    ? `A ${length}-digit PIN has only ${formatCount(10 ** length)} possibilities: anyone who gets hold of your encrypted data could guess it quickly. ${RECOMMENDATION}`
    : `A PIN this short can be guessed quickly by anyone who gets hold of your encrypted data. ${RECOMMENDATION}`
}

/**
 * Rate a PIN. Without an estimator (still loading) only what's certain is
 * reported: a short PIN is Weak with its warning; anything else is
 * `pending` ("Checking…").
 */
export function assessPinStrength(
  pin: string,
  estimator?: PinGuessEstimator | null,
  options: { userInputs?: string[]; kdf?: PinKdfParams } = {},
): PinStrength {
  if (!pin) return { level: 'empty', label: '', warning: null, hint: RECOMMENDATION, crackTime: null, pending: false }

  const length = [...pin].length
  const digitsOnly = /^[0-9]+$/.test(pin)
  const short = length < RECOMMENDED_PIN_LENGTH

  if (!estimator) {
    if (short) {
      return { level: 'weak', label: 'Weak', warning: shortWarning(pin, length), hint: CHOICE_IS_YOURS, crackTime: null, pending: true }
    }
    return { level: 'empty', label: 'Checking…', warning: null, hint: RECOMMENDATION, crackTime: null, pending: true }
  }

  const guesses = Math.max(1, estimator.guesses(pin.slice(0, MAX_ESTIMATED_LENGTH), options.userInputs ?? []))
  const seconds = guesses / offlineGuessesPerSecond(options.kdf)
  const crackTime = formatCrackTime(seconds)
  const predictable = guesses < PREDICTABLE_GUESSES

  let level: PinStrengthLevel
  if (short || seconds < FAIR_SECONDS) level = 'weak'
  else if (seconds < STRONG_SECONDS) level = 'fair'
  else level = 'strong'

  let warning: string | null = null
  if (predictable) {
    warning = `This PIN is one of the first an attacker would try, so anyone who gets hold of your encrypted data could unlock it almost instantly. ${RECOMMENDATION}`
  } else if (short) {
    warning = shortWarning(pin, length)
  } else if (level === 'weak') {
    warning = `Someone who gets hold of your encrypted data could guess this PIN in ${crackTime}. ${RECOMMENDATION}`
  }

  const strengthen = digitsOnly
    ? 'Mixing in letters, or using a passphrase, makes it much harder to guess.'
    : 'A few more characters, or a passphrase, make it much harder to guess.'
  const label = level === 'weak' ? 'Weak' : level === 'fair' ? 'Fair' : 'Strong'
  const hint = warning
    ? CHOICE_IS_YOURS
    : level === 'fair'
      ? `Someone with your encrypted data would need ${crackTime} to guess it. ${strengthen}`
      : 'Hard to guess, even for someone with your encrypted data.'
  return { level, label, warning, hint, crackTime, pending: false }
}

/** Test hook: forget the loaded estimator. */
export function _resetPinStrengthEstimatorForTests(): void {
  estimatorPromise = null
}
