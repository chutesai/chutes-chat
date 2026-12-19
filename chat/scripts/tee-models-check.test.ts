// @vitest-environment node
// chat/scripts/tee-models-check.mjs: the live TEE model set against the bundle's E2E_MODELS map.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CATALOG_URL, CHUTE_URL, MODELS_PATH, code, compare, disqualifiers, getJson, inSync, liveModels, main, parseMap, proposalKey,
  renderMap,
} from './tee-models-check.mjs'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const D = '44444444-4444-4444-8444-444444444444'

const MODELS_TS = `/**
 * The map.
 *
 * Source, as of 2026-12-01T00:00Z: the catalog.
 */

export const E2E_MODELS: Readonly<Record<string, string>> = Object.freeze({
  'org/a-TEE': '${A}',
  'org/b-TEE': '${B}',
})

export const OTHER = Object.freeze({
  'not/the-map': 'x',
})
`

const record = (chuteId: string, name: string, over: Record<string, unknown> = {}) => ({
  chute_id: chuteId, name, tee: true, allow_external_egress: false, disabled: false, user: { username: 'chutes' }, ...over,
})

/** A fetch answering the catalog and the chute records; every other URL is a 404. Records each URL asked. */
function fakeFetch(catalog: unknown[], records: Record<string, unknown>, statuses: Record<string, number[]> = {}) {
  const asked: string[] = []
  const fetchImpl = async (url: string) => {
    asked.push(url)
    const queued = statuses[url]?.shift()
    if (queued) return new Response('{}', { status: queued })
    if (url === CATALOG_URL) return Response.json({ object: 'list', data: catalog })
    const id = url.startsWith(CHUTE_URL) ? url.slice(CHUTE_URL.length) : ''
    if (id in records) return Response.json(records[id])
    return new Response('{"detail":"not found"}', { status: 404 })
  }
  return { fetchImpl: fetchImpl as unknown as typeof fetch, asked }
}

const noSleep = async () => {}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function modelsFile(text = MODELS_TS) {
  const dir = mkdtempSync(join(tmpdir(), 'tee-models-check-'))
  dirs.push(dir)
  const path = join(dir, 'models.ts')
  writeFileSync(path, text)
  return path
}

describe('parseMap and renderMap', () => {
  it('reads the real models.ts', () => {
    const { entries } = parseMap(readFileSync(MODELS_PATH, 'utf8'))
    expect(entries.length).toBeGreaterThan(0)
    expect(new Set(entries.map(([model]) => model)).size).toBe(entries.length)
  })

  it('reads the map only, in order', () => {
    expect(parseMap(MODELS_TS).entries).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('refuses a map it does not understand', () => {
    expect(() => parseMap(MODELS_TS.replace(`  'org/b-TEE': '${B}',\n`, `  'org/b-TEE': '${B}', // note\n`))).toThrow(/not a map entry/)
    expect(() => parseMap(MODELS_TS.replace(B, 'ABCDEF22-2222-4222-8222-222222222222'))).toThrow(/expected form/)
    expect(() => parseMap(MODELS_TS.replace(B, 'not-a-uuid'))).toThrow(/expected form/)
    expect(() => parseMap(MODELS_TS.replace('org/b-TEE', 'org/a-TEE'))).toThrow(/twice/)
    expect(() => parseMap(MODELS_TS.replace('Source, as of', 'Source at'))).toThrow(/Source, as of/)
    expect(() => parseMap(MODELS_TS.replace('E2E_MODELS', 'MODELS'))).toThrow(/one E2E_MODELS map/)
  })

  it('rewrites the entries and the time, and nothing else', () => {
    const next = renderMap(MODELS_TS, [['org/b-TEE', B], ['org/c-TEE', C]], '2026-12-19T18:00Z')
    expect(next).toBe(
      MODELS_TS.replace(`  'org/a-TEE': '${A}',\n`, '')
        .replace(`  'org/b-TEE': '${B}',\n`, `  'org/b-TEE': '${B}',\n  'org/c-TEE': '${C}',\n`)
        .replace('2026-12-01T00:00Z', '2026-12-19T18:00Z'),
    )
    expect(parseMap(next).entries).toEqual([['org/b-TEE', B], ['org/c-TEE', C]])
  })

  it('never writes an id outside the expected form', () => {
    expect(() => renderMap(MODELS_TS, [["org/x'-TEE", C]], '2026-12-19T18:00Z')).toThrow(/refusing/)
    expect(() => renderMap(MODELS_TS, [['org/x-TEE', 'not-a-uuid']], '2026-12-19T18:00Z')).toThrow(/refusing/)
  })
})

describe('code', () => {
  it('quotes a catalog value as one plain code span', () => {
    expect(code('@someone [x](https://example.com)')).toBe('`@someone [x](https://example.com)`')
    expect(code('a`b\nc\u202e')).toBe("`a'b?c?`")
    expect(code('x'.repeat(200))).toBe(`\`${'x'.repeat(160)}...\``)
  })
})

describe('disqualifiers', () => {
  it('qualifies a chutes-owned TEE chute with egress off', () => {
    expect(disqualifiers(record(A, 'org/a-TEE'), A, 'org/a-TEE')).toEqual([])
  })

  it('names every reason a chute fails', () => {
    expect(disqualifiers(null, A, 'x')).toEqual(['no public chute record'])
    expect(disqualifiers(record(A, 'x', { allow_external_egress: true }), A, 'x')).toEqual(['external egress is not off'])
    expect(disqualifiers(record(A, 'x', { allow_external_egress: undefined }), A, 'x')).toEqual(['external egress is not off'])
    expect(disqualifiers(record(A, 'x', { tee: false }), A, 'x')).toEqual(['`tee` is not true'])
    expect(disqualifiers(record(A, 'x', { user: { username: 'someone' } }), A, 'x')).toEqual(['owned by `someone`, not chutes'])
    expect(disqualifiers(record(A, 'x', { user: null }), A, 'x')).toEqual(['owned by nobody named, not chutes'])
    expect(disqualifiers(record(B, 'x'), A, 'x')).toEqual(['the record names another chute'])
    // Another model's chute: the record is a qualifying chute, but not this model's.
    expect(disqualifiers(record(A, 'org/other-TEE'), A, 'org/a-TEE')).toEqual(["the chute's name is `org/other-TEE`"])
  })
})

describe('liveModels and compare', () => {
  const catalog = [
    { id: 'org/a-TEE', chute_id: A, confidential_compute: true },
    { id: 'org/b-TEE', chute_id: B, confidential_compute: true },
    { id: 'org/new-TEE', chute_id: C, confidential_compute: true },
    { id: 'org/plain', chute_id: D, confidential_compute: false },
  ]

  it('adds a new qualifying model and reads only the TEE chutes', async () => {
    const { fetchImpl, asked } = fakeFetch(catalog, {
      [A]: record(A, 'org/a-TEE'), [B]: record(B, 'org/b-TEE'), [C]: record(C, 'org/new-TEE'),
    })
    const live = await liveModels({ fetchImpl, sleep: noSleep })
    expect(asked).toEqual([CATALOG_URL, `${CHUTE_URL}${A}`, `${CHUTE_URL}${B}`, `${CHUTE_URL}${C}`])
    const result = compare(parseMap(MODELS_TS).entries, live)
    expect(result.added).toEqual([{ model: 'org/new-TEE', chuteId: C }])
    expect(result.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B], ['org/new-TEE', C]])
    expect(inSync(result)).toBe(false)
  })

  it('keeps a listed model that no longer qualifies, and does not add a new one that fails', async () => {
    const { fetchImpl } = fakeFetch(catalog, {
      [A]: record(A, 'org/a-TEE', { allow_external_egress: true }), [B]: record(B, 'org/b-TEE'),
      [C]: record(C, 'org/new-TEE', { user: { username: 'someone' } }),
    })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.kept).toEqual([{ model: 'org/a-TEE', chuteId: A, reasons: ['external egress is not off'] }])
    expect(result.skipped.map((entry: { model: string }) => entry.model)).toEqual(['org/new-TEE'])
    expect(result.added).toEqual([])
    expect(result.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('keeps a model the catalog now lists as not TEE', async () => {
    const { fetchImpl } = fakeFetch([{ ...catalog[0], confidential_compute: false }, catalog[1]], { [B]: record(B, 'org/b-TEE') })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.kept).toEqual([{ model: 'org/a-TEE', chuteId: A, reasons: ['the catalog lists it as not TEE'] }])
    expect(result.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('drops a model the catalog no longer lists', async () => {
    const { fetchImpl } = fakeFetch([catalog[1]], { [B]: record(B, 'org/b-TEE') })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.gone).toEqual([{ model: 'org/a-TEE', chuteId: A }])
    expect(result.next).toEqual([['org/b-TEE', B]])
  })

  it('moves a model to its new chute only when the new chute qualifies', async () => {
    const moved = [{ ...catalog[0], chute_id: C }, catalog[1]]
    const good = fakeFetch(moved, { [C]: record(C, 'org/a-TEE'), [B]: record(B, 'org/b-TEE') })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl: good.fetchImpl, sleep: noSleep }))
    expect(result.changed).toEqual([{ model: 'org/a-TEE', from: A, to: C }])
    expect(result.next).toEqual([['org/a-TEE', C], ['org/b-TEE', B]])

    const bad = fakeFetch(moved, { [C]: record(C, 'org/a-TEE', { tee: false }), [B]: record(B, 'org/b-TEE') })
    const kept = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl: bad.fetchImpl, sleep: noSleep }))
    expect(kept.changed).toEqual([])
    expect(kept.kept).toEqual([{ model: 'org/a-TEE', chuteId: A, reasons: [`the catalog names chute \`${C}\``, '`tee` is not true'] }])
    expect(kept.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('refuses ids outside the expected form without reading their chute', async () => {
    const { fetchImpl, asked } = fakeFetch(
      [catalog[0], catalog[1], { id: "org/x'-TEE", chute_id: C, confidential_compute: true }, { id: 'org/y-TEE', chute_id: '../users/me', confidential_compute: true }],
      { [A]: record(A, 'org/a-TEE'), [B]: record(B, 'org/b-TEE') },
    )
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.refused.map((entry: { model: string }) => entry.model)).toEqual(["org/x'-TEE", 'org/y-TEE'])
    expect(asked.some((url) => url.includes('users'))).toBe(false)
    expect(result.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('never maps a model to a chute named otherwise, new or already mapped', async () => {
    const pointed = [catalog[0], catalog[1], { id: 'org/new-TEE', chute_id: A, confidential_compute: true }]
    const { fetchImpl } = fakeFetch(pointed, { [A]: record(A, 'org/a-TEE'), [B]: record(B, 'org/other-TEE') })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.added).toEqual([])
    expect(result.skipped.map((entry: { model: string }) => entry.model)).toEqual(['org/new-TEE'])
    expect(result.kept).toEqual([{ model: 'org/b-TEE', chuteId: B, reasons: ["the chute's name is `org/other-TEE`"] }])
    expect(result.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B]])
  })

  it('notes a disabled chute', async () => {
    const { fetchImpl } = fakeFetch(catalog.slice(0, 2), { [A]: record(A, 'org/a-TEE', { disabled: true }), [B]: record(B, 'org/b-TEE') })
    const result = compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl, sleep: noSleep }))
    expect(result.notes).toEqual([{ model: 'org/a-TEE', notes: ['the chute is disabled'] }])
    expect(inSync(result)).toBe(true)
  })

  it('gives the same outcome and key whatever the catalog order', async () => {
    const E = '55555555-5555-4555-8555-555555555555'
    const wide = [
      catalog[0], catalog[1],
      { id: 'org/z-TEE', chute_id: D, confidential_compute: true },
      { id: 'org/m-TEE', chute_id: E, confidential_compute: true },
      { id: 'org/new-TEE', chute_id: C, confidential_compute: true },
    ]
    const records = {
      [A]: record(A, 'org/a-TEE'), [B]: record(B, 'org/b-TEE'), [C]: record(C, 'org/new-TEE'), [D]: record(D, 'org/z-TEE'),
      [E]: record(E, 'org/m-TEE', { tee: false }),
    }
    const run = async (order: unknown[]) => compare(parseMap(MODELS_TS).entries, await liveModels({ fetchImpl: fakeFetch(order, records).fetchImpl, sleep: noSleep }))
    const first = await run(wide)
    const second = await run([...wide].reverse())
    expect(first.next).toEqual([['org/a-TEE', A], ['org/b-TEE', B], ['org/new-TEE', C], ['org/z-TEE', D]])
    expect(second).toEqual(first)
    expect(proposalKey(second)).toBe(proposalKey(first))
    expect(proposalKey(first)).toMatch(/^[0-9a-f]{12}$/)
    // The key follows the outcome, not the skipped models or the notes.
    const quiet = await run(wide.filter((entry) => (entry as { id: string }).id !== 'org/m-TEE'))
    expect(proposalKey(quiet)).toBe(proposalKey(first))
    const other = await run(wide.filter((entry) => (entry as { id: string }).id !== 'org/z-TEE'))
    expect(proposalKey(other)).not.toBe(proposalKey(first))
  })

  it('refuses a catalog with no TEE model', async () => {
    const { fetchImpl } = fakeFetch([catalog[3]], {})
    await expect(liveModels({ fetchImpl, sleep: noSleep })).rejects.toThrow(/no model with confidential_compute/)
  })
})

describe('getJson', () => {
  it('retries 5xx and 429, not other refusals', async () => {
    const url = `${CHUTE_URL}${A}`
    const retried = fakeFetch([], { [A]: record(A, 'x') }, { [url]: [503, 429] })
    await expect(getJson(url, { fetchImpl: retried.fetchImpl, sleep: noSleep })).resolves.toMatchObject({ chute_id: A })
    expect(retried.asked).toHaveLength(3)

    const refused = fakeFetch([], {}, { [url]: [403] })
    await expect(getJson(url, { fetchImpl: refused.fetchImpl, sleep: noSleep })).rejects.toThrow(/answered 403/)
    expect(refused.asked).toHaveLength(1)

    const down = fakeFetch([], {}, { [url]: [502, 502, 502] })
    await expect(getJson(url, { fetchImpl: down.fetchImpl, sleep: noSleep })).rejects.toThrow(/answered 502/)
  })

  it('answers null for a 404 only when asked to', async () => {
    const { fetchImpl } = fakeFetch([], {})
    await expect(getJson(`${CHUTE_URL}${A}`, { fetchImpl, sleep: noSleep, missingOk: true })).resolves.toBeNull()
    await expect(getJson(`${CHUTE_URL}${A}`, { fetchImpl, sleep: noSleep })).rejects.toThrow(/answered 404/)
  })
})

describe('main', () => {
  const live = [
    { id: 'org/a-TEE', chute_id: A, confidential_compute: true },
    { id: 'org/b-TEE', chute_id: B, confidential_compute: true },
    { id: 'org/new-TEE', chute_id: C, confidential_compute: true },
  ]
  const records = { [A]: record(A, 'org/a-TEE'), [B]: record(B, 'org/b-TEE'), [C]: record(C, 'org/new-TEE') }
  const now = () => new Date('2026-12-19T18:42:31Z')

  it('reports without writing, then writes and matches', async () => {
    const path = modelsFile()
    const out: string[] = []
    const run = (argv: string[]) => main(argv, { fetchImpl: fakeFetch(live, records).fetchImpl, sleep: noSleep, out: (line: string) => out.push(line), modelsPath: path, now })
    expect(await run([])).toBe(1)
    expect(readFileSync(path, 'utf8')).toBe(MODELS_TS)
    expect(out.join('\n')).toContain(`- \`org/new-TEE\` ${C}`)

    expect(await run(['--write'])).toBe(0)
    const written = readFileSync(path, 'utf8')
    expect(parseMap(written).entries).toEqual([['org/a-TEE', A], ['org/b-TEE', B], ['org/new-TEE', C]])
    expect(written).toContain('Source, as of 2026-12-19T18:42Z:')

    expect(await run([])).toBe(0)
    expect(await run(['--write'])).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(written)
  })

  it('writes the report and key files and leaves a kept model for a reviewer (exit 1)', async () => {
    const path = modelsFile()
    const reportPath = join(dirs[0]!, 'report.md')
    const keyPath = join(dirs[0]!, 'key')
    const fetchImpl = fakeFetch(live, { ...records, [B]: record(B, 'org/b-TEE', { allow_external_egress: true }) }).fetchImpl
    expect(await main(['--write', '--report', reportPath, '--key-file', keyPath], { fetchImpl, sleep: noSleep, out: () => {}, modelsPath: path, now })).toBe(1)
    expect(readFileSync(keyPath, 'utf8')).toMatch(/^[0-9a-f]{12}\n$/)
    expect(parseMap(readFileSync(path, 'utf8')).entries).toEqual([['org/a-TEE', A], ['org/b-TEE', B], ['org/new-TEE', C]])
    expect(readFileSync(reportPath, 'utf8')).toContain(`- \`org/b-TEE\` ${B}: external egress is not off`)
  })

  it('refuses a catalog that drops most of the map, and writes nothing', async () => {
    const path = modelsFile()
    const fetchImpl = fakeFetch([live[2]], records).fetchImpl
    await expect(main(['--write'], { fetchImpl, sleep: noSleep, out: () => {}, modelsPath: path, now })).rejects.toThrow(/partial/)
    expect(readFileSync(path, 'utf8')).toBe(MODELS_TS)
  })

  it('refuses unknown arguments', async () => {
    await expect(main(['--writ'], { fetchImpl: fakeFetch(live, records).fetchImpl, modelsPath: modelsFile() })).rejects.toThrow(/usage/)
  })
})
