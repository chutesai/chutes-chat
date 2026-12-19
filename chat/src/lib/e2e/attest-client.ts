/**
 * The page's side of the attestation worker (attest-worker.ts): one worker for the session, started on first use, its
 * requests answered by id. Sign-out terminates it (its caches hold only public material, but nothing of the session
 * stays). Without Worker support (or when it cannot start) the same code runs on the main thread.
 */

import { auth } from '../auth'
import type { InstanceVerdict, SearchVerdict, SearchVerifyRequest, VerifyRequest, WorkerAnswer, WorkerMessage, WorkerRequest } from './attest-types'
import type { EvidenceBundle } from './attest-core'
import type { SearchEvidenceBundle } from '../websearch/vm-attest'

auth.onAuthCleared(() => stopAttestation())

const REQUEST_TIMEOUT_MS = 60_000

let worker: Worker | null = null
let fallback: Promise<import('./attest-core').Attestor> | null = null
let nextId = 1
const pending = new Map<number, { resolve: (answer: WorkerAnswer) => void; timer: ReturnType<typeof setTimeout> }>()

function startWorker(): Worker | null {
  if (worker) return worker
  if (typeof Worker === 'undefined') return null
  try {
    worker = new Worker(new URL('./attest-worker.ts', import.meta.url), { type: 'module', name: 'e2e-attest' })
  } catch {
    return null
  }
  worker.onmessage = (event: MessageEvent<WorkerAnswer>) => {
    const entry = pending.get(event.data?.id)
    if (!entry) return
    pending.delete(event.data.id)
    clearTimeout(entry.timer)
    entry.resolve(event.data)
  }
  worker.onerror = () => {
    // A worker that fails to load answers nothing: every waiting request becomes "no verdict", and the next one
    // starts a fresh worker.
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.resolve({ id, ok: false, error: 'the verification worker failed' })
    }
    pending.clear()
    worker?.terminate()
    worker = null
  }
  return worker
}

function ask(message: WorkerMessage): Promise<WorkerAnswer> {
  const running = startWorker()
  const id = nextId++
  if (!running) {
    fallback ??= import('./attest-core').then(({ createAttestor }) => createAttestor())
    return fallback.then(async (attestor): Promise<WorkerAnswer> => {
      try {
        if (message.type === 'verify') return { id, ok: true, verdicts: await attestor.verifyInstances(message.request, message.csrfToken) }
        if (message.type === 'verify_search') return { id, ok: true, search: await attestor.verifySearchInstance(message.request) }
        if (message.type === 'search_bundle') return { id, ok: true, bundle: attestor.searchBundle(message.instanceId) }
        return { id, ok: true, bundle: attestor.bundle(message.chuteId, message.instanceId) }
      } catch (error) {
        return { id, ok: false, error: error instanceof Error ? error.message : 'verification failed' }
      }
    })
  }
  return new Promise<WorkerAnswer>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ id, ok: false, error: 'the verification took too long' })
    }, REQUEST_TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    running.postMessage({ ...message, id } as WorkerRequest)
  })
}

/** Verify listed instances of a chute. Never throws: a failure is an `unavailable` verdict per instance. */
export async function verifyListedInstances(request: VerifyRequest): Promise<InstanceVerdict[]> {
  const answer = await ask({ type: 'verify', request, csrfToken: auth.getCsrfToken() })
  if (answer.ok && answer.verdicts) return answer.verdicts
  const error = answer.ok ? 'no verdict' : answer.error
  const now = Date.now()
  return request.instances.map((instance) => ({
    chuteId: request.chuteId,
    instanceId: instance.instanceId,
    e2ePubkey: instance.e2ePubkey,
    configId: instance.configId,
    version: instance.version,
    verified: false,
    level: null,
    code: 'unavailable' as const,
    reason: error,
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
    verifier: 'none',
  }))
}

/** Verify one web search VM instance (lib/websearch). Never throws: a failure is a verdict that is not verified. */
export async function verifySearchInstance(request: SearchVerifyRequest): Promise<SearchVerdict> {
  const answer = await ask({ type: 'verify_search', request })
  if (answer.ok && answer.search) return answer.search
  return {
    endpointId: request.endpointId,
    instanceId: request.instanceId,
    e2ePubkey: null,
    verified: false,
    code: 'unavailable',
    reason: answer.ok ? 'no verdict' : answer.error,
    validUntil: null,
    verifiedAt: Date.now(),
    tcbStatus: null,
    matched: null,
    measurementKeySha256: null,
    mrtd: null,
    rtmr0: null,
    verifier: 'none',
  }
}

/** The last verification of a web search VM instance in this session, for the evidence download. */
export async function searchEvidenceBundle(instanceId: string): Promise<SearchEvidenceBundle | null> {
  const answer = await ask({ type: 'search_bundle', instanceId })
  return answer.ok ? ((answer.bundle as SearchEvidenceBundle | null) ?? null) : null
}

/** The evidence record the drawer offers for download. */
export async function evidenceBundle(chuteId: string, instanceId: string): Promise<EvidenceBundle | null> {
  const answer = await ask({ type: 'bundle', chuteId, instanceId })
  return answer.ok ? ((answer.bundle as EvidenceBundle | null) ?? null) : null
}

/** Stop the worker (sign-out). */
export function stopAttestation(): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer)
    entry.resolve({ id, ok: false, error: 'stopped' })
  }
  pending.clear()
  worker?.terminate()
  worker = null
  fallback = null
}
