/**
 * Python semantics the context code depends on, so the browser computes the
 * same numbers and strings as the server's context services:
 *
 * - `round()` rounds half to even (`round(2.5) == 2`), not half up;
 * - `len(str)` counts code points, not UTF-16 units;
 * - `str.strip()` uses Python's whitespace set;
 * - `float()` / `int()` accept numeric strings and booleans and fail on the rest;
 * - truthiness: empty lists and dicts are false, NaN is true;
 * - `str(x)` of a non-string value (malformed history content).
 */

/** A JSON object (Python dict): not null, not an array. */
export function isDict(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python `round(x)` to an integer: ties go to the even neighbour. */
export function pyRound(x: number): number {
  if (!Number.isFinite(x)) return x
  const floor = Math.floor(x)
  const diff = x - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

/** Python `a // b` for numbers. */
export function fdiv(a: number, b: number): number {
  return Math.floor(a / b)
}

/** Python `max(a, b)` (the first wins ties; NaN never replaces a value). */
export function pyMax(a: number, b: number): number {
  return b > a ? b : a
}

/** Python `min(a, b)`. */
export function pyMin(a: number, b: number): number {
  return b < a ? b : a
}

/** Python `len(s)`: code points. */
export function pyLen(text: string): number {
  let count = text.length
  for (let i = 0; i < text.length - 1; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        count -= 1
        i += 1
      }
    }
  }
  return count
}

function isPySpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d)
    || (code >= 0x1c && code <= 0x20)
    || code === 0x85
    || code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
}

/** Python `s.strip()`. */
export function pyStrip(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && isPySpace(text.charCodeAt(start))) start += 1
  while (end > start && isPySpace(text.charCodeAt(end - 1))) end -= 1
  return start === 0 && end === text.length ? text : text.slice(start, end)
}

/** Python `s.lstrip()`. */
export function pyLStrip(text: string): string {
  let start = 0
  while (start < text.length && isPySpace(text.charCodeAt(start))) start += 1
  return start === 0 ? text : text.slice(start)
}

/** Python truthiness. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isDict(value)) return Object.keys(value).length > 0
  return true
}

const FLOAT_RE = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/
const INT_RE = /^[+-]?\d(?:_?\d)*$/

/** Python `float(value)`, or null where it raises TypeError / ValueError. */
export function pyFloat(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return null
  const text = pyStrip(value)
  if (/^[+-]?(?:inf|infinity)$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity
  if (/^[+-]?nan$/i.test(text)) return Number.NaN
  if (!FLOAT_RE.test(text)) return null
  return Number(text.replace(/_/g, ''))
}

/**
 * Python `int(value)`, or null where it raises. Floats truncate toward zero;
 * NaN and infinities (ValueError / OverflowError) are null.
 */
export function pyInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return null
  const text = pyStrip(value)
  if (!INT_RE.test(text)) return null
  return Number.parseInt(text.replace(/_/g, ''), 10)
}

/** Python `int(value or 0)` for values that should be ints (0 where Python would raise). */
export function intOrZero(value: unknown): number {
  if (!pyTruthy(value)) return 0
  return pyInt(value) ?? 0
}

function pyNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  return String(value)
}

function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
      .split(quote).join(`\\${quote}`)
    return `${quote}${escaped}${quote}`
  }
  return pyStr(value)
}

/** Python `str(value)` for JSON values. */
export function pyStr(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return pyNumber(value)
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isDict(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/** Python `==` for JSON values (dict key order does not matter). */
export function pyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => pyEqual(item, b[index]))
  }
  if (isDict(a) && isDict(b)) {
    const keys = Object.keys(a)
    if (keys.length !== Object.keys(b).length) return false
    return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && pyEqual(a[key], b[key]))
  }
  return false
}
