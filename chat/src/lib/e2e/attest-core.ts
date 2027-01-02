/**
 * Browser-side attestation: whether a listed E2E key belongs to a genuine, measured TEE instance of the chute, before
 * the page encrypts anything to it. Runs in the attestation worker (attest-worker.ts).
 *
 * The verifier is chutes-attest's inference-evidence profile in the browser (the vendored chutes-attest-web package,
 * pinned by sha256: chat/vendor/chutes-attest-web.json), with Intel's DCAP quote verification in WebAssembly that is
 * loaded from this origin and checked against its pinned sha256 before it is compiled.
 *
 * Inputs and where they come from:
 * - the instance's TEE evidence: our backend's shared cache (`GET /api/chat/e2e/evidence/{chute}`), fetched once a day
 *   under a public bucket nonce the browser recomputes (bucket.ts), so the cache can withhold or delay evidence but not
 *   make a bad key pass;
 * - the TDX measurement list and the image digests: directly from api.chutes.ai (exact-path CSP entries), Chutes'
 *   published claims;
 * - Intel's collateral and NVIDIA's verdicts: through our relay (`/api/chat/e2e/pccs`, `/nras`), signed by Intel and
 *   NVIDIA and checked here against the pinned roots, so the relay cannot forge them.
 * None of these requests carries content.
 */

import {
  API_VERSION,
  DCAP_WASM_SHA256,
  createVerifierCache,
  dcapLoaded,
  loadDcap,
  parseImageDigests,
  parseMeasurements,
  verifyInstance,
  type Fetcher,
  type ImageDigests,
  type InstanceResult,
  type MeasurementList,
} from 'chutes-attest-web'
import { bucketAccepted, bucketAcceptedUntil, bucketNonce } from './bucket'
import { sha256Hex, utf8 } from './bytes'
import type { InstanceVerdict, ListedInstance, SearchVerdict, SearchVerifyRequest, VerdictCode, VerifyRequest } from './attest-types'
import { ATTEST_WEB_PIN } from './attest-pin'
import { createVmAttestor, type SearchEvidenceBundle } from '../websearch/vm-attest'
import type { SearchPins } from '../websearch/pin'

// The Playwright build reads recorded copies from its own origin (chat/e2e/e2e-frontend.sh), so no test leaves the
// machine; every other build compiles this choice out.
const TEST_BUILD = import.meta.env.PUBLIC_CHAT_E2E_TEST_ATTEST === '1'
export const MEASUREMENTS_URL = TEST_BUILD ? '/__e2e/tdx-measurements.json' : 'https://api.chutes.ai/servers/tdx/measurements'
export const IMAGE_DIGESTS_URL = TEST_BUILD ? '/__e2e/image-digests.json' : 'https://api.chutes.ai/chutes/image_digests'
const MEASUREMENTS_TTL_MS = 600_000
/** Without the list no instance can be checked and nothing is sent, so a short fault is waited out. */
const MEASUREMENTS_PAUSES_MS = [1000, 3000]
const IMAGE_DIGESTS_TTL_MS = 60_000
const INTEL_ROOT_CA_DER = 'https://certificates.trustedservices.intel.com/IntelSGXRootCA.der'
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024
const EVIDENCE_RETRIES = 2
/** A pass lasts this long at most. Then the same evidence is judged again, by Intel's, NVIDIA's and Chutes' answers of that time. */
export const VERDICT_SECONDS = 900
const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/

export const VERIFIER_NAME = `chutes-attest-web ${ATTEST_WEB_PIN.version} (${ATTEST_WEB_PIN.source})`

export interface AttestorOptions {
  fetch?: typeof fetch
  csrfToken?: () => string | null
  now?: () => number
  /** The DCAP module's bytes (tests); else the bundled file. */
  dcapBytes?: () => Promise<Uint8Array>
  sleep?: (ms: number) => Promise<void>
  /** The web search VMs' pins (tests); else the bundle's (lib/websearch/pin.ts). */
  searchPins?: SearchPins
}

interface Cached<T> { value: T; expires: number }

interface EvidenceAnswer {
  bucket: number
  fetchedAt: number
  /** The `evidence` object as served (Chutes' `/chutes/{id}/evidence` shape). */
  evidence: Record<string, unknown>
}

interface NoEvidence {
  missing: string
  /** When the cache says it may be in, else null. */
  retryInMs: number | null
}

class Unavailable extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(await response.arrayBuffer())
  if (buffer.length > limit) throw new Unavailable('an answer was larger than expected')
  return buffer
}

/** The relay address for one of the verifier's requests; anything else is refused (no other network). */
export function relayUrl(url: string, origin: string): string {
  const base = `${origin}/api/chat/e2e/`
  if (url.startsWith(base)) return url
  if (url === INTEL_ROOT_CA_DER) return `${base}intel-certs/IntelSGXRootCA.der`
  throw new Error('the verifier asked for an address outside the relay')
}

function refusal(instance: ListedInstance, chuteId: string, code: VerdictCode, reason: string, now: number, verifier = VERIFIER_NAME): InstanceVerdict {
  return {
    chuteId,
    instanceId: instance.instanceId,
    e2ePubkey: instance.e2ePubkey,
    configId: instance.configId,
    version: instance.version,
    verified: false,
    level: null,
    code,
    reason: reason.slice(0, 500),
    validUntil: null,
    verifiedAt: now,
    bucket: null,
    evidenceFetchedAt: null,
    evidenceSha256: null,
    measurement: null,
    layout: null,
    tcbStatus: null,
    gpuMode: null,
    gpuScope: null,
    sharedVm: null,
    gpus: null,
    workload: null,
    imageDigestPinned: false,
    checks: null,
    measurementListSha256: null,
    imageDigestsSha256: null,
    verifier,
  }
}

export interface EvidenceBundle {
  format: 'chutes-chat.e2e-evidence.v1'
  chute_id: string
  instance_id: string
  e2e_pubkey: string
  config_id: string | null
  version: string | null
  bucket: number
  nonce: string
  fetched_at: number
  evidence: unknown
  measurement_list_sha256: string | null
  image_digests_sha256: string | null
  verdict: InstanceVerdict
}

export function createAttestor(options: AttestorOptions = {}) {
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const cache = createVerifierCache()
  let measurements: Cached<MeasurementList> | null = null
  let imageDigests: Cached<ImageDigests> | null = null
  let dcap: Promise<void> | null = null
  const bundles = new Map<string, EvidenceBundle>()

  const ensureDcap = () => {
    if (dcapLoaded()) return Promise.resolve()
    dcap ??= (async () => {
      // The chat's own pin of the reviewed package: a swapped tarball with another module is refused here too.
      if (DCAP_WASM_SHA256 !== ATTEST_WEB_PIN.dcapWasmSha256) throw new Error('the verifier package is not the pinned one')
      const bytes = options.dcapBytes
        ? await options.dcapBytes()
        : await (async () => {
            const { default: url } = await import('chutes-attest-web/dcap.wasm?url')
            const response = await doFetch(url, { credentials: 'same-origin' })
            if (!response.ok) throw new Error(`the DCAP module answered ${response.status}`)
            return new Uint8Array(await response.arrayBuffer())
          })()
      await loadDcap(bytes as Uint8Array<ArrayBuffer>)
    })().catch((error) => {
      dcap = null
      throw error
    })
    return dcap
  }

  const publicDocument = async (url: string): Promise<Uint8Array> => {
    const response = await doFetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
    if (!response.ok) throw new Unavailable(`${url} answered ${response.status}`)
    return readBounded(response, 16 * 1024 * 1024)
  }

  const measurementList = async (): Promise<MeasurementList> => {
    if (measurements && now() < measurements.expires) return measurements.value
    let bytes: Uint8Array | null = null
    for (const pause of MEASUREMENTS_PAUSES_MS) {
      bytes = await publicDocument(MEASUREMENTS_URL).catch(() => null)
      if (bytes) break
      await sleep(pause)
    }
    const value = parseMeasurements(bytes ?? (await publicDocument(MEASUREMENTS_URL)), MEASUREMENTS_URL)
    measurements = { value, expires: now() + MEASUREMENTS_TTL_MS }
    return value
  }

  const digestList = async (): Promise<ImageDigests> => {
    if (imageDigests && now() < imageDigests.expires) return imageDigests.value
    const value = parseImageDigests(await publicDocument(IMAGE_DIGESTS_URL))
    imageDigests = { value, expires: now() + IMAGE_DIGESTS_TTL_MS }
    return value
  }

  const evidenceOf = async (origin: string, chuteId: string, instanceId: string): Promise<EvidenceAnswer | NoEvidence> => {
    const url = `${origin}/api/chat/e2e/evidence/${encodeURIComponent(chuteId)}?instance_id=${encodeURIComponent(instanceId)}`
    try {
      const response = await doFetch(url, { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) {
        const retryAfter = Number(response.headers.get('Retry-After'))
        const wait = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000, 10_000)
        return { missing: `the evidence cache answered ${response.status}`, retryInMs: response.status === 503 ? wait : null }
      }
      const value: unknown = JSON.parse(new TextDecoder().decode(await readBounded(response, MAX_EVIDENCE_BYTES)))
      if (!isObject(value) || value.chute_id !== chuteId || !Number.isSafeInteger(value.bucket) || typeof value.fetched_at !== 'number' || !isObject(value.evidence)) {
        return { missing: 'the evidence answer is malformed', retryInMs: null }
      }
      return { bucket: value.bucket as number, fetchedAt: value.fetched_at * 1000, evidence: value.evidence }
    } catch (error) {
      return { missing: `could not read the evidence: ${(error as Error)?.message ?? 'error'}`, retryInMs: null }
    }
  }

  /** Each instance's evidence. Asked again only while none is in: one that is missing doesn't hold up the others. */
  const evidenceFor = async (origin: string, chuteId: string, instanceIds: string[]): Promise<Array<EvidenceAnswer | NoEvidence>> => {
    for (let attempt = 0; ; attempt += 1) {
      const answers = await Promise.all(instanceIds.map((id) => evidenceOf(origin, chuteId, id)))
      if (attempt >= EVIDENCE_RETRIES || answers.some((answer) => !('missing' in answer))) return answers
      const waits = answers.flatMap((answer) => ('missing' in answer && answer.retryInMs !== null ? [answer.retryInMs] : []))
      if (waits.length === 0) return answers
      await sleep(Math.min(...waits))
    }
  }

  const verdictFrom = (
    instance: ListedInstance,
    chuteId: string,
    result: InstanceResult,
    context: { checkedAt: number; bucket: number; fetchedAt: number; evidenceSha256: string | null; gpus: InstanceVerdict['gpus']; measurementListSha256: string; imageDigestsSha256: string | null },
  ): InstanceVerdict => {
    const details = result.details
    const checks = details.checks
      ? Object.fromEntries(Object.entries(details.checks).map(([id, check]) => [id, { result: String(check.result), detail: check.detail }]))
      : null
    const validUntil = result.verified && result.validUntil ? Math.min(result.validUntil.getTime(), context.checkedAt + VERDICT_SECONDS * 1000, bucketAcceptedUntil(context.bucket)) : null
    return {
      chuteId,
      instanceId: instance.instanceId,
      e2ePubkey: instance.e2ePubkey,
      configId: instance.configId,
      version: instance.version,
      verified: result.verified && validUntil !== null && validUntil > now(),
      level: result.level,
      code: result.code as VerdictCode,
      reason: result.reason,
      validUntil,
      verifiedAt: context.checkedAt,
      bucket: context.bucket,
      evidenceFetchedAt: context.fetchedAt,
      evidenceSha256: context.evidenceSha256,
      measurement: details.measurement,
      layout: details.layout,
      tcbStatus: details.tcbStatus,
      gpuMode: details.gpuMode,
      gpuScope: details.gpuScope,
      sharedVm: details.sharedVm,
      gpus: result.verified ? context.gpus : null,
      // Only an attested workload is shown (a passing verdict): never the evidence's unattested one, nor the record's.
      workload: result.verified ? details.workload : null,
      imageDigestPinned: details.imageDigestPinned,
      checks,
      measurementListSha256: context.measurementListSha256,
      imageDigestsSha256: context.imageDigestsSha256,
      verifier: `${VERIFIER_NAME}; ${API_VERSION}`,
    }
  }

  async function verifyInstances(request: VerifyRequest, csrfToken: string | null): Promise<InstanceVerdict[]> {
    const { chuteId, origin } = request
    const at = now()
    if (!ID.test(chuteId)) throw new Error('invalid chute id')
    const instances = request.instances.slice(0, 5)
    const listed = instances.filter((instance) => ID.test(instance.instanceId) && typeof instance.e2ePubkey === 'string')
    const out = new Map<string, InstanceVerdict>()
    for (const instance of instances) {
      if (!listed.includes(instance)) out.set(instance.instanceId, refusal(instance, chuteId, 'not_listed', 'the listing entry is malformed', at))
    }
    if (listed.length === 0) return instances.map((instance) => out.get(instance.instanceId)!)

    let answers: Array<EvidenceAnswer | NoEvidence>
    let list: MeasurementList
    let digests: ImageDigests | null = null
    try {
      ;[answers, list] = await Promise.all([evidenceFor(origin, chuteId, listed.map((i) => i.instanceId)), measurementList(), ensureDcap()]).then(
        ([evidence, measured]) => [evidence, measured] as const,
      )
      digests = await digestList().catch(() => null)
    } catch (error) {
      const reason = error instanceof Unavailable ? error.message : `could not verify: ${(error as Error)?.message ?? 'error'}`
      for (const instance of listed) out.set(instance.instanceId, refusal(instance, chuteId, 'unavailable', reason, at))
      return instances.map((instance) => out.get(instance.instanceId)!)
    }

    const fetcher: Fetcher = async (url, init) => {
      const headers: Record<string, string> = { ...(init.headers ?? {}) }
      if (init.method === 'POST' && csrfToken) headers['X-CSRF-Token'] = csrfToken
      return doFetch(relayUrl(url, origin), {
        method: init.method,
        headers,
        body: init.body as BodyInit | undefined,
        signal: init.signal,
        credentials: 'same-origin',
        redirect: 'error',
      })
    }

    const testVerifier = import.meta.env.PUBLIC_CHAT_E2E_TEST_ATTEST === '1' ? await import('./test-attest') : null

    await Promise.all(listed.map(async (instance, index) => {
      const answer = answers[index]!
      if ('missing' in answer) {
        out.set(instance.instanceId, refusal(instance, chuteId, 'unavailable', answer.missing, at))
        return
      }
      if (!bucketAccepted(answer.bucket, now())) {
        out.set(instance.instanceId, refusal(instance, chuteId, 'unavailable', `the evidence's bucket ${answer.bucket} is outside the accepted window`, at))
        return
      }
      // Never the cache's nonce: the browser's own, for the bucket the evidence names.
      const nonce = await bucketNonce(chuteId, answer.bucket)
      const entries = Array.isArray(answer.evidence.evidence) ? (answer.evidence.evidence as unknown[]) : []
      const rawEntry = entries.find((entry) => isObject(entry) && entry.instance_id === instance.instanceId)
      const evidenceSha256 = rawEntry ? await sha256Hex(utf8(JSON.stringify(rawEntry))) : null
      let verdict: InstanceVerdict
      if (testVerifier && isObject(rawEntry) && isObject(rawEntry.test_attestation)) {
        verdict = { ...(await testVerifier.verifyTestInstance({ chuteId, instance, entry: rawEntry, nonce, bucket: answer.bucket, fetchedAt: answer.fetchedAt, now: now() })), evidenceSha256 }
      } else {
        const checkedAt = now()
        const result = await verifyInstance(
          { chuteId, instanceId: instance.instanceId, configId: instance.configId, version: instance.version, chuteEvidence: utf8(JSON.stringify(answer.evidence)), fetchedAt: answer.fetchedAt },
          {
            nonce,
            e2ePubkey: instance.e2ePubkey,
            measurements: list,
            imageDigests: digests,
            fetcher,
            cache,
            now: checkedAt,
            // The verifier counts from the fetch, a verdict here from this check (verdictFrom).
            maxAge: Math.ceil(Math.max(0, checkedAt - answer.fetchedAt) / 1000) + VERDICT_SECONDS,
            pccsUrl: `${origin}/api/chat/e2e/pccs`,
            nrasAttestUrl: `${origin}/api/chat/e2e/nras`,
            nrasJwksUrl: `${origin}/api/chat/e2e/nras/jwks`,
          },
        )
        // What NVIDIA's verdict covers on a pass: `attested` GPUs of the matched row's `of` (1 of 8 for a pod on one GPU
        // of a shared VM).
        const gpu = result.details.gpu
        const gpus = gpu ? { attested: gpu.attested, total: Number(gpu.of ?? gpu.attested) } : null
        verdict = verdictFrom(instance, chuteId, result, {
          checkedAt,
          bucket: answer.bucket,
          fetchedAt: answer.fetchedAt,
          evidenceSha256,
          gpus,
          measurementListSha256: list.sha256,
          imageDigestsSha256: digests?.sha256 ?? null,
        })
      }
      out.set(instance.instanceId, verdict)
      bundles.set(`${chuteId}/${instance.instanceId}`, {
        format: 'chutes-chat.e2e-evidence.v1',
        chute_id: chuteId,
        instance_id: instance.instanceId,
        e2e_pubkey: instance.e2ePubkey,
        config_id: instance.configId,
        version: instance.version,
        bucket: answer.bucket,
        nonce,
        fetched_at: Math.floor(answer.fetchedAt / 1000),
        evidence: rawEntry ?? null,
        measurement_list_sha256: list.sha256,
        image_digests_sha256: digests?.sha256 ?? null,
        verdict,
      })
    }))
    return instances.map((instance) => out.get(instance.instanceId)!)
  }

  // The web search VMs (lib/websearch): the same DCAP module, collateral cache and relay mapping.
  const searchVerifier = createVmAttestor({
    fetch: (input, init) => doFetch(input, init),
    now,
    ensureDcap,
    cache,
    relayUrl,
    pins: options.searchPins,
    verifierName: `${VERIFIER_NAME}; ${API_VERSION}`,
  })

  return {
    verifyInstances,
    /** One web search VM instance (lib/websearch/vm-attest.ts). Never throws. */
    verifySearchInstance(request: SearchVerifyRequest): Promise<SearchVerdict> {
      return searchVerifier.verifySearchInstance(request)
    },
    /** The last verification of a web search VM instance, as a downloadable record (public material only). */
    searchBundle(instanceId: string): SearchEvidenceBundle | null {
      return searchVerifier.bundle(instanceId)
    },
    /** The last evidence verified for the instance, as a downloadable record (no content: public evidence only). */
    bundle(chuteId: string, instanceId: string): EvidenceBundle | null {
      return bundles.get(`${chuteId}/${instanceId}`) ?? null
    },
  }
}

export type Attestor = ReturnType<typeof createAttestor>
