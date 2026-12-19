/**
 * E2E v2 against chutes-vm-endpoint-gate's vectors (testdata/e2e_v2.json, copied unchanged from the gate at bae3f14
 * and pinned by sha256 below and in testdata/SOURCES; the gate's own SHA256SUMS line).
 *
 * The browser is the client, so what runs here is the client's side of each case:
 * - requests R1–R33 and R15a, in file order against one replay cache: each blob is opened with the vectors' VM key
 *   under this module's v2 constants (info and AAD), gunzipped with the client's bounded gunzip, and its envelope
 *   judged with the client's own rules (`envelopeMalformed`, `streamMismatch`, which `sealV2Request` applies to
 *   everything it seals). The binding, method, route and clock/replay checks are the gate's (in its order); they
 *   run here as a small model so that every case's outcome is checked, and the admitted ones must give the expected
 *   body, path, stream flag, nonce and response key. The admitted envelopes must also be byte for byte what
 *   `envelopeBytes` writes for the same fields (the SDK's compact JSON in its field order).
 * - the 5 answers, opened with the vectors' response key and each request's digest: the sealed status and body, a
 *   blob bound to another request or sealed to another key refused, a presented status that differs refused;
 * - the stream S1 and its 3 broken variants (no end, two chunks swapped, a chunk repeated), plus injected lines,
 *   a chunk before `e2e_init`, a second `e2e_init`, a presented status that differs and anything after the end.
 * The 15 refusal bodies are in refusals.test.ts. The replay-cache bound is the gate's alone (nothing to run here).
 */
// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { b64decode, b64encode, concat, gunzip, sha256, utf8 } from '../e2e/bytes'
import { loadMlkem, mlkemDecaps } from '../e2e/mlkem'
import { deriveKey, MIN_BLOB_BYTES, open, ResponseKey } from '../e2e/v1'
import {
  AAD_REQUEST_V2,
  buildEnvelope,
  envelopeBytes,
  envelopeMalformed,
  INFO_REQUEST_V2,
  readV2Stream,
  sealV2Request,
  streamMismatch,
  V2AnswerError,
  V2RequestSecret,
  V2StreamFailure,
  type V2Envelope,
} from './v2'

const VECTORS_URL = new URL('./testdata/e2e_v2.json', import.meta.url)
const VECTORS_SHA256 = '8a234e285d67aaaca148a029333b1c78a419ca300b1db6b7ef79b25b4e56cbe9'
const RAW = readFileSync(VECTORS_URL)
const V = JSON.parse(RAW.toString('utf8'))

interface RequestCase {
  name: string
  blob_b64: string
  blob_sha256: string
  presented_path: string
  method: string
  now_ms: number
  own?: string
  expect: { refused?: [number, string]; admit?: boolean; body?: unknown; path?: string; stream?: boolean; nonce?: string; e2e_response_pk_sha256?: string }
}

const REQUESTS = V.requests as RequestCase[]
const blobOf = (name: string) => b64decode(REQUESTS.find((r) => r.name.split(' ', 1)[0] === name)!.blob_b64)
const VM_DK = b64decode(V.vm_key.decapsulation_key_b64)
const responseKey = () => new ResponseKey({ publicKey: b64decode(V.response_key.public_key_b64), secretKey: b64decode(V.response_key.decapsulation_key_b64) })

beforeAll(async () => {
  await loadMlkem(new Uint8Array(readFileSync(new URL('../e2e/mlkem.wasm', import.meta.url))))
})

class Refused extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

/** What the gate opens: the blob under the VM key with the v2 request info and AAD. */
async function openRequest(blob: Uint8Array): Promise<Uint8Array> {
  if (blob.length < MIN_BLOB_BYTES) throw new Error('short blob')
  const ct = blob.subarray(0, 1088)
  const key = await deriveKey(mlkemDecaps(ct, VM_DK), ct, INFO_REQUEST_V2)
  return open(key, blob.subarray(1088), utf8(AAD_REQUEST_V2))
}

/** JSON with `ts` (top level) required to be an integer literal on the wire, as the gate's strict reader does. */
function parseEnvelope(plain: Uint8Array): unknown {
  let tsLiteral: string | null = null
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain), function (this: unknown, key: string, val: unknown, context?: { source?: string }) {
    if (key === 'ts' && this && typeof this === 'object' && 'v' in (this as object)) tsLiteral = context?.source ?? null
    return val
  })
  if (value && typeof value === 'object' && 'ts' in value && (tsLiteral === null || !/^-?[0-9]+$/.test(tsLiteral))) return null
  return value
}

/** The gate's checks in its order (the client's own rules for the envelope), against one replay cache. */
function gateModel() {
  const seen = new Set<string>()
  const routes = V.routes as Array<{ path: string; stream: boolean }>
  return async (c: RequestCase): Promise<{ envelope: V2Envelope; plain: Uint8Array }> => {
    let compressed: Uint8Array
    try {
      compressed = await openRequest(b64decode(c.blob_b64))
    } catch {
      throw new Refused(400, 'e2e_v2_undecryptable')
    }
    let plain: Uint8Array
    let envelope: unknown
    try {
      plain = await gunzip(compressed)
      envelope = parseEnvelope(plain)
    } catch {
      throw new Refused(400, 'e2e_v2_malformed')
    }
    if (envelopeMalformed(envelope)) throw new Refused(400, 'e2e_v2_malformed')
    const env = envelope as V2Envelope
    if (c.own === 'unknown') throw new Refused(503, 'e2e_v2_identity_unknown')
    if (env.endpoint_id !== V.identity.endpoint_id) throw new Refused(403, 'e2e_v2_wrong_endpoint')
    if (env.instance_id !== V.identity.instance_id) throw new Refused(403, 'e2e_v2_wrong_instance')
    if (c.method !== 'POST') throw new Refused(405, 'e2e_v2_method')
    if (c.presented_path !== env.path) throw new Refused(403, 'e2e_v2_wrong_path')
    if (!routes.some((r) => r.path === env.path && r.stream === env.stream)) throw new Refused(404, 'e2e_v2_route_not_served')
    if (streamMismatch(env)) throw new Refused(400, 'e2e_v2_stream_mismatch')
    if (env.ts < c.now_ms - 120_000) throw new Refused(400, 'e2e_v2_stale')
    if (env.ts > c.now_ms + 60_000) throw new Refused(400, 'e2e_v2_from_the_future')
    if (seen.has(env.nonce)) throw new Refused(409, 'e2e_v2_replayed')
    seen.add(env.nonce)
    return { envelope: env, plain: plain! }
  }
}

function sseStream(text: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes = typeof text === 'string' ? utf8(text) : text
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // In uneven pieces, so lines arrive split across reads.
      for (let i = 0; i < bytes.length; i += 97) controller.enqueue(bytes.slice(i, i + 97))
      controller.close()
    },
  })
}

async function readAll(sse: string | Uint8Array, digestOf: string, presented = 200) {
  const secret = new V2RequestSecret(responseKey(), await sha256(blobOf(digestOf)))
  const parts: Uint8Array[] = []
  const result = await readV2Stream(sseStream(sse), { secret, presentedStatus: presented, onData: (payload) => parts.push(payload) })
  return { ...result, data: concat(...parts) }
}

describe('the gate’s e2e_v2.json', () => {
  it('is the pinned copy of chutes-vm-endpoint-gate bae3f14', () => {
    expect(createHash('sha256').update(RAW).digest('hex')).toBe(VECTORS_SHA256)
    const sources = readFileSync(new URL('./testdata/SOURCES', import.meta.url), 'utf8')
    expect(sources).toContain(`${VECTORS_SHA256}  e2e_v2.json  chutesai/chutes-vm-endpoint-gate@bae3f14792fff646c4930d2187abf15984895133`)
    expect(V.schema).toBe('chutes.tdx-endpoint-vectors.e2e-v2.v1')
    expect(REQUESTS).toHaveLength(34)
    expect(V.answers).toHaveLength(5)
    expect(V.stream.variants).toHaveLength(3)
  })
})

describe('requests R1–R33 and R15a', () => {
  it('give every expected outcome, in file order against one replay cache', async () => {
    const gate = gateModel()
    const outcomes: string[] = []
    for (const c of REQUESTS) {
      expect(createHash('sha256').update(b64decode(c.blob_b64)).digest('hex'), c.name).toBe(c.blob_sha256)
      let result: Awaited<ReturnType<ReturnType<typeof gateModel>>> | null = null
      try {
        result = await gate(c)
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        expect(c.expect.refused, `${c.name}: refused ${error.status} ${error.code}`).toEqual([error.status, error.code])
        outcomes.push(`${c.name.split(' ', 1)[0]} ${error.code}`)
        continue
      }
      expect(c.expect.admit, `${c.name}: admitted`).toBe(true)
      const { envelope, plain } = result
      expect(envelope.body, c.name).toEqual(c.expect.body)
      expect([envelope.path, envelope.stream, envelope.nonce], c.name).toEqual([c.expect.path, c.expect.stream, c.expect.nonce])
      expect(createHash('sha256').update(b64decode(envelope.e2e_response_pk)).digest('hex'), c.name).toBe(c.expect.e2e_response_pk_sha256)
      // The client writes the same bytes for the same fields (compact JSON, the SDK's field order, UTF-8 as is).
      const rebuilt = buildEnvelope(
        { endpointId: envelope.endpoint_id, instanceId: envelope.instance_id, path: envelope.path, stream: envelope.stream },
        envelope.body,
        b64decode(envelope.e2e_response_pk),
        { nonce: envelope.nonce, nowMs: envelope.ts },
      )
      expect(new TextDecoder().decode(envelopeBytes(rebuilt)), c.name).toBe(new TextDecoder().decode(plain))
      outcomes.push(`${c.name.split(' ', 1)[0]} admitted`)
    }
    expect(outcomes).toHaveLength(34)
    expect(outcomes.filter((o) => o.endsWith('admitted'))).toEqual(['R1 admitted', 'R2 admitted', 'R6 admitted', 'R7 admitted', 'R15 admitted'])
  })

  it('the client seals what the gate admits, and refuses to seal what it would refuse', async () => {
    const r1 = REQUESTS[0]!
    const binding = { endpointId: V.identity.endpoint_id, instanceId: V.identity.instance_id, path: '/v1/compress', stream: false }
    const sealed = await sealV2Request(V.vm_key.public_key_b64, binding, r1.expect.body as Record<string, unknown>, { nowMs: r1.now_ms, responseKey: responseKey() })
    expect(sealed.envelope.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(sealed.secret.digest).toString('hex')).toBe(createHash('sha256').update(sealed.blob).digest('hex'))
    const admitted = await gateModel()({ ...r1, name: 'own', blob_b64: b64encode(sealed.blob), blob_sha256: '', expect: {} })
    expect(admitted.envelope.body).toEqual(r1.expect.body)
    expect(admitted.envelope.ts).toBe(r1.now_ms)

    const refuse = (b: typeof binding, body: Record<string, unknown>) => sealV2Request(V.vm_key.public_key_b64, b, body)
    await expect(refuse(binding, { stream: 'false' })).rejects.toThrow(/stream/)
    await expect(refuse({ ...binding, stream: true }, { stream: 1 })).rejects.toThrow(/stream/)
    await expect(refuse({ ...binding, path: 'v1/compress' }, {})).rejects.toThrow(/invalid/)
    await expect(refuse({ ...binding, endpointId: 'a\u0007b' }, {})).rejects.toThrow(/invalid/)
    await expect(refuse({ ...binding, instanceId: 'x'.repeat(257) }, {})).rejects.toThrow(/invalid/)
    await expect(refuse(binding, { n: Number.NaN })).rejects.toThrow(/JSON/)
    await expect(sealV2Request(b64encode(new Uint8Array(1183)), binding, {})).rejects.toThrow()
  })
})

describe('the 5 answers', () => {
  it('open with the sealed status and body, and refuse the rest', async () => {
    for (const a of V.answers as Array<{ name: string; request: string; wire_body?: string; http_status: number; blob_b64: string; expect: { status?: number; body_b64?: string; refused?: string } }>) {
      const secret = new V2RequestSecret(responseKey(), await sha256(blobOf(a.request)))
      const blob = b64decode(a.blob_b64)
      // What the VM wrote to the relay; the relay passes the blob alone (application/octet-stream).
      if (a.wire_body) expect(a.wire_body, a.name).toBe(JSON.stringify({ e2e: a.blob_b64 }))
      if (a.expect.refused) {
        const error = await secret.openAnswer(blob, a.http_status).then(() => null, (e: unknown) => e)
        expect(error, a.name).toBeInstanceOf(V2AnswerError)
        expect((error as V2AnswerError).reason, a.name).toBe(a.expect.refused.startsWith('presented status') ? 'status_mismatch' : 'undecryptable')
        continue
      }
      const opened = await secret.openAnswer(blob, a.http_status)
      expect(opened.status, a.name).toBe(a.expect.status)
      expect(b64encode(opened.body), a.name).toBe(a.expect.body_b64)
    }
  })

  it('refuses an answer opened for another request', async () => {
    const secret = new V2RequestSecret(responseKey(), await sha256(blobOf('R2')))
    await expect(secret.openAnswer(b64decode(V.answers[0].blob_b64), 200)).rejects.toMatchObject({ reason: 'undecryptable' })
    await expect(secret.openAnswer(new Uint8Array(100), 200)).rejects.toMatchObject({ reason: 'undecryptable' })
  })
})

describe('the stream S1 and its variants', () => {
  const raw = Buffer.from(V.stream.sse_b64, 'base64').toString('utf8')
  const lines = raw.split('\n\n').filter(Boolean)
  const [init, ...chunks] = lines as [string, ...string[]]
  const join = (parts: string[]) => parts.join('\n\n') + '\n\n'

  it('is S1 as pinned, and reads to its sealed end', async () => {
    expect(createHash('sha256').update(Buffer.from(V.stream.sse_b64, 'base64')).digest('hex')).toBe(V.stream.sse_sha256)
    const read = await readAll(raw, V.stream.request)
    expect(read.status).toBe(200)
    expect(b64encode(read.data)).toBe(V.stream.expect.data_b64)
    expect(read.chunks).toBe(chunks.length)
  })

  it('refuses each broken variant', async () => {
    const expected: Record<string, string> = { 'refused: cut short': 'cut_short', 'refused: out of order': 'out_of_order' }
    for (const variant of V.stream.variants as Array<{ name: string; drop_chunk?: number; swap?: [number, number]; repeat?: number; expect: string }>) {
      const seq = [...chunks]
      if (variant.drop_chunk !== undefined) seq.splice(variant.drop_chunk, 1)
      else if (variant.swap) [seq[variant.swap[0]], seq[variant.swap[1]]] = [seq[variant.swap[1]]!, seq[variant.swap[0]]!]
      else if (variant.repeat !== undefined) seq.splice(variant.repeat, 0, seq[variant.repeat]!)
      const error = await readAll(join([init, ...seq]), V.stream.request).then(() => null, (e: unknown) => e)
      expect(error, variant.name).toBeInstanceOf(V2StreamFailure)
      expect((error as V2StreamFailure).reason, variant.name).toBe(expected[variant.expect])
    }
  })

  it('refuses injected lines, a chunk before e2e_init, a second e2e_init and a changed status; tolerates comments', async () => {
    const reasonOf = async (sse: string, request = V.stream.request, presented = 200) =>
      (await readAll(sse, request, presented).then(() => null, (e: unknown) => e) as V2StreamFailure | null)?.reason
    expect(await reasonOf(join([init, chunks[0]!, 'data: {"usage": {"prompt_tokens": 1}}', ...chunks.slice(1)]))).toBe('injected')
    expect(await reasonOf(join([init, chunks[0]!, 'data: {"e2e": "x", "extra": 1}', ...chunks.slice(1)]))).toBe('injected')
    expect(await reasonOf(join([chunks[0]!, init, ...chunks.slice(1)]))).toBe('undecryptable')
    expect(await reasonOf(join([init, init, ...chunks]))).toBe('undecryptable')
    expect(await reasonOf(join([init]))).toBe('cut_short')
    expect(await reasonOf('')).toBe('cut_short')
    expect(await reasonOf(raw, V.stream.request, 201)).toBe('head')
    // Bound to its own request: R1's digest does not open R2's stream.
    expect(await reasonOf(raw, 'R1')).toBe('undecryptable')
    const withComments = await readAll(join([': keepalive', init, ': keepalive', ...chunks, ': keepalive']), V.stream.request)
    expect(b64encode(withComments.data)).toBe(V.stream.expect.data_b64)
  })

  it('a connection that breaks after the sealed end loses nothing; one that breaks before it is cut short', async () => {
    const breaking = (text: string) => {
      let sent = false
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(new TypeError('network connection was reset'))
          sent = true
          controller.enqueue(utf8(text))
        },
      })
    }
    const read = async (text: string) => {
      const secret = new V2RequestSecret(responseKey(), await sha256(blobOf(V.stream.request)))
      const parts: Uint8Array[] = []
      const result = await readV2Stream(breaking(text), { secret, presentedStatus: 200, onData: (payload) => parts.push(payload) })
      return { ...result, data: concat(...parts) }
    }
    expect(b64encode((await read(raw)).data)).toBe(V.stream.expect.data_b64)
    const error = await read(join([init, ...chunks.slice(0, -1)])).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(V2StreamFailure)
    expect((error as V2StreamFailure).reason).toBe('cut_short')
    expect((error as V2StreamFailure).message).toMatch(/broke off/)
  })

  it('refuses anything after the sealed end (as the SDK does)', async () => {
    const reasonOf = async (sse: string) => (await readAll(sse, V.stream.request).then(() => null, (e: unknown) => e) as V2StreamFailure | null)?.reason
    expect(await reasonOf(join([init, ...chunks, chunks.at(-1)!]))).toBe('after_end')
    expect(await reasonOf(join([init, ...chunks, chunks[1]!]))).toBe('after_end')
    expect(await reasonOf(join([init, ...chunks, 'data: {"usage": {}}']))).toBe('after_end')
    expect(await reasonOf(raw + 'data: [DONE]')).toBe('after_end')
  })
})
