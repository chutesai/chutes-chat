/** What the attestation worker (attest-worker.ts) and the page (attest-client.ts) exchange. Structured-clone safe. */

/** One listed instance to verify (its `/e2e/instances` entry). */
export interface ListedInstance {
  instanceId: string
  e2ePubkey: string
  configId: string | null
  version: string | null
}

export interface VerifyRequest {
  chuteId: string
  instances: ListedInstance[]
  /** The chat origin (the relay routes live there). */
  origin: string
}

/** The verifier's codes (chutes-attest's e2e-verifier); `not_listed` also marks a malformed listing entry. */
export type VerdictCode =
  | 'ok'
  | 'not_listed'
  | 'quote_invalid'
  | 'debug'
  | 'tcb'
  | 'measurement'
  | 'key_binding'
  | 'responder'
  | 'gpu'
  | 'workload'
  | 'unavailable'
  | 'timeout'
  /** This device's clock is more than 60 s behind NVIDIA's, and nothing else failed. */
  | 'clock'

export type VerdictLevel = 'strong' | 'vm'

/** A verdict on one listed key, as the drawer and the reply's record show it. */
export interface InstanceVerdict {
  chuteId: string
  instanceId: string
  e2ePubkey: string
  configId: string | null
  version: string | null
  verified: boolean
  level: VerdictLevel | null
  code: VerdictCode
  reason: string
  /** Encrypt to the key only before this (ms). */
  validUntil: number | null
  verifiedAt: number
  /** The evidence's bucket and when the cache fetched it (ms). */
  bucket: number | null
  evidenceFetchedAt: number | null
  /** sha256 of the instance's evidence entry as served (the record per reply names it). */
  evidenceSha256: string | null
  measurement: { name: string; version: string } | null
  layout: 'bound' | 'unbound' | null
  tcbStatus: string | null
  gpuMode: string | null
  /** What the GPU check does not cover (NVIDIA's scope), and the shared-VM note ("1 of 8 GPUs attested"). */
  gpuScope: string | null
  sharedVm: string | null
  /** GPUs whose evidence NVIDIA verified for this instance, of the GPUs its measurement row's VM has. */
  gpus: { attested: number; total: number } | null
  workload: { image_digest: string; chute_id: string; config_id: string } | null
  imageDigestPinned: boolean
  checks: Record<string, { result: string; detail: string }> | null
  measurementListSha256: string | null
  imageDigestsSha256: string | null
  /** The verifier that answered (chutes-attest-web and its source, or the test root of the Playwright build). */
  verifier: string
}

/** One web search VM instance to verify (lib/websearch): the listing as the relay served it, and the instance. */
export interface SearchVerifyRequest {
  /** The validator's listing (`GET /api/chat/search/instances`), byte for byte. */
  listing: Uint8Array
  /** The endpoint the listing names (the page read it first). */
  endpointId: string
  instanceId: string
  /** The chat origin (the relay routes live there). */
  origin: string
}

/**
 * A verdict on one search VM's listed key (chutes-attest-web's `verifyVmEndpointInstance`). `code` is its code:
 * `ok`, `listing_invalid`, `not_listed`, `attest_invalid`, `quote_invalid`, `debug`, `tcb`, `binding`,
 * `machine_type`, `measurements_unsigned`, `measurements_unmatched`, `unavailable`, `timeout`, or `clock` (in the
 * package's code type; its VM check never gives it); and `busy` or `too_fast` when the relay refused the evidence for
 * the service's limit or this user's. `unavailable`, `timeout`, `clock`, `busy` and `too_fast` are "no verdict": asked
 * again next time; every other code but `ok` is a decided refusal.
 */
export interface SearchVerdict {
  /** The endpoint the listing was read for (a pinned one). */
  endpointId: string
  instanceId: string
  e2ePubkey: string | null
  verified: boolean
  code: string
  /** The rows that failed or could not be decided, one line each. */
  reason: string
  /** Encrypt to the key only before this (ms). */
  validUntil: number | null
  verifiedAt: number
  tcbStatus: string | null
  /** The measurement document and entry the quote matched. */
  matched: { documentSha256: string; entryIndex: number; machineType: string; imageSha256: string } | null
  /** SHA-256 of the pinned Ed25519 key that signed the matched document, lower hex. */
  measurementKeySha256: string | null
  /** The quote's MRTD and RTMR0, lower hex. */
  mrtd: string | null
  rtmr0: string | null
  verifier: string
}

export type WorkerMessage =
  | { type: 'verify'; request: VerifyRequest; csrfToken: string | null }
  | { type: 'bundle'; chuteId: string; instanceId: string }
  | { type: 'verify_search'; request: SearchVerifyRequest }
  | { type: 'search_bundle'; instanceId: string }

export type WorkerRequest = WorkerMessage & { id: number }

export type WorkerAnswer =
  | { id: number; ok: true; verdicts?: InstanceVerdict[]; bundle?: unknown; search?: SearchVerdict }
  | { id: number; ok: false; error: string }
