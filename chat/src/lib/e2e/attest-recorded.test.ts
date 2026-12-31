/**
 * Recorded evidence of an 8x H200 instance through the attestation core and the vendored verifier: the relay's addresses
 * answer with what Intel and NVIDIA signed for it. testdata/h200-1.5.0 is chutes-attest v0.13.0's test case of that name.
 */
// @vitest-environment node
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { gunzipSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { chuteEntry, gpuRequest, parseChuteEvidence } from 'chutes-attest-web'

const testdata = (path: string) => readFileSync(new URL(`./testdata/${path}`, import.meta.url))
const recorded = (name: string) => testdata(`h200-1.5.0/${name}`)
const json = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes))
const CASE: { chute_id: string; instance_id: string; nonce: string; evidence_at: string } = json(recorded('case.json'))
const EVIDENCE: { evidence: Array<{ gpu_evidence: Array<{ evidence: string }>; gpu_evidence_raw?: string | null }> } = json(gunzipSync(recorded('chute-evidence.json.gz')))
const LISTED = (json(recorded('listing.json')).instances as Array<{ instance_id: string; e2e_pubkey: string }>).find((instance) => instance.instance_id === CASE.instance_id)!
const AT = Date.parse(CASE.evidence_at)

// The recording's nonce is its own, not a bucket's.
vi.mock('./bucket', async (importOriginal) => ({ ...await importOriginal<typeof import('./bucket')>(), bucketNonce: async () => CASE.nonce }))

import { createAttestor } from './attest-core'
import { currentBucket } from './bucket'

const ORIGIN = 'https://chat.example'
const RELAY = `${ORIGIN}/api/chat/e2e/`

/** The recorded answers at the relay's addresses; `asked` gets each request to NVIDIA. */
function relay(asked: Array<{ claims_version: string }>) {
  const intel: Record<string, string> = json(recorded('collateral.json'))
  const chain = (name: string) => encodeURIComponent(intel[name]!)
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url === 'https://api.chutes.ai/servers/tdx/measurements') return new Response(testdata('tdx-measurements.json'))
    if (url === 'https://api.chutes.ai/chutes/image_digests') return new Response(testdata('image-digests.json'))
    const path = url.startsWith(RELAY) ? url.slice(RELAY.length).split('?')[0]! : url
    switch (path) {
      case `evidence/${CASE.chute_id}`:
        return Response.json({ chute_id: CASE.chute_id, bucket: currentBucket(AT), fetched_at: AT / 1000, evidence: EVIDENCE })
      case 'pccs/sgx/certification/v4/pckcrl':
        return new Response(Buffer.from(intel.pck_crl!, 'hex'), { headers: { 'SGX-PCK-CRL-Issuer-Chain': chain('pck_crl_issuer_chain') } })
      case 'pccs/sgx/certification/v4/rootcacrl':
        return new Response(intel.root_ca_crl)
      case 'pccs/tdx/certification/v4/tcb':
        return new Response(`{"tcbInfo":${intel.tcb_info},"signature":"${intel.tcb_info_signature}"}`, { headers: { 'TCB-Info-Issuer-Chain': chain('tcb_info_issuer_chain') } })
      case 'pccs/tdx/certification/v4/qe/identity':
        return new Response(`{"enclaveIdentity":${intel.qe_identity},"signature":"${intel.qe_identity_signature}"}`, { headers: { 'SGX-Enclave-Identity-Issuer-Chain': chain('qe_identity_issuer_chain') } })
      case 'nras':
        asked.push(json(init!.body as Uint8Array))
        return new Response(recorded('nras-answer.json'))
      case 'nras/jwks':
        return new Response(recorded('nras-jwks.json'))
      default:
        return new Response('', { status: 404 })
    }
  }
}

it('verifies the instance with Intel’s and NVIDIA’s own signatures', async () => {
  const asked: Array<{ claims_version: string }> = []
  const dcap = createRequire(import.meta.url).resolve('chutes-attest-web/dcap.wasm')
  const attestor = createAttestor({ fetch: relay(asked) as typeof fetch, now: () => AT, dcapBytes: async () => new Uint8Array(readFileSync(dcap)) })
  const instance = { instanceId: CASE.instance_id, e2ePubkey: LISTED.e2e_pubkey, configId: null, version: null }
  const [verdict] = await attestor.verifyInstances({ chuteId: CASE.chute_id, origin: ORIGIN, instances: [instance] }, null)
  expect(verdict).toMatchObject({ verified: true, level: 'vm', code: 'ok', measurement: { version: '1.5.0' }, gpus: { attested: 8, total: 8 } })
  expect(asked.map((request) => request.claims_version)).toEqual(['3.0'])
})

it.each([
  { age: 'a day', minutes: 24 * 60, validUntil: AT + 900_000 },
  // Never past the two days, which end with this bucket.
  { age: 'almost two days', minutes: 48 * 60 - 5, validUntil: (currentBucket(AT) + 1) * 300_000 },
])('verifies evidence fetched $age ago for 15 minutes from the check', async ({ minutes, validUntil }) => {
  const dcap = createRequire(import.meta.url).resolve('chutes-attest-web/dcap.wasm')
  const fetchedAt = AT - minutes * 60_000
  const answers = relay([])
  const old = async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith(`${RELAY}evidence/`)
      ? Response.json({ chute_id: CASE.chute_id, bucket: currentBucket(fetchedAt), fetched_at: fetchedAt / 1000, evidence: EVIDENCE })
      : answers(input, init)
  const attestor = createAttestor({ fetch: old as typeof fetch, now: () => AT, dcapBytes: async () => new Uint8Array(readFileSync(dcap)) })
  const instance = { instanceId: CASE.instance_id, e2ePubkey: LISTED.e2e_pubkey, configId: null, version: null }
  const [verdict] = await attestor.verifyInstances({ chuteId: CASE.chute_id, origin: ORIGIN, instances: [instance] }, null)
  expect(verdict).toMatchObject({ verified: true, code: 'ok', verifiedAt: AT, validUntil, evidenceFetchedAt: fetchedAt })
})

/** A report with its opaque data in the layout of newer NVIDIA drivers: behind a header, a value type in every field. */
function newerLayout(evidence: string): string {
  const report = Buffer.from(evidence, 'base64')
  const start = 77 + report.readUIntLE(42, 3)
  const end = start + 2 + report.readUInt16LE(start)
  const fields = [Buffer.from('NVDAOD\0\0\x02\0\0\0', 'latin1')]
  for (let at = start + 2; at < end; ) {
    const next = at + 4 + report.readUInt16LE(at + 2)
    fields.push(report.subarray(at, at + 2), Buffer.from([0x85, 0]), report.subarray(at + 2, next))
    at = next
  }
  const data = Buffer.concat(fields)
  const length = Buffer.alloc(2)
  length.writeUInt16LE(data.length)
  return Buffer.concat([report.subarray(0, start), length, data, report.subarray(end)]).toString('base64')
}

it('reads both layouts of a GPU report, and asks NVIDIA about the newer one in claims version 4.0', () => {
  const claimsVersion = (evidence: typeof EVIDENCE) => {
    const entry = chuteEntry(parseChuteEvidence(new TextEncoder().encode(JSON.stringify(evidence)), CASE.chute_id), CASE.instance_id)!
    return json(gpuRequest(entry.gpuEvidence, '0'.repeat(64))).claims_version
  }
  expect(claimsVersion(EVIDENCE)).toBe('3.0')
  const newer = structuredClone(EVIDENCE)
  for (const entry of newer.evidence) entry.gpu_evidence = entry.gpu_evidence.map((gpu) => ({ ...gpu, evidence: newerLayout(gpu.evidence) }))
  expect(claimsVersion(newer)).toBe('4.0')
})
