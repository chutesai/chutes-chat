/// <reference lib="webworker" />

// The attestation worker (attest-core.ts): verifies listed E2E keys (inference instances, and the web search VMs of
// lib/websearch) off the main thread, so the page never blocks on
// DCAP, X.509 or NVIDIA's tokens. Bundled by Vite as a module worker and served from this origin: its script response
// carries the static CSP (lib/csp.ts), whose 'wasm-unsafe-eval' lets it compile the DCAP module, and whose connect-src
// names the two public api.chutes.ai documents it reads. It keeps Intel's collateral, NVIDIA's key set and the
// measurement list in memory between requests.

import { createAttestor } from './attest-core'
import type { WorkerAnswer, WorkerRequest } from './attest-types'

const scope = self as unknown as DedicatedWorkerGlobalScope
const attestor = createAttestor()

scope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  let answer: WorkerAnswer
  try {
    if (message.type === 'verify') {
      answer = { id: message.id, ok: true, verdicts: await attestor.verifyInstances(message.request, message.csrfToken) }
    } else if (message.type === 'verify_search') {
      answer = { id: message.id, ok: true, search: await attestor.verifySearchInstance(message.request) }
    } else if (message.type === 'search_bundle') {
      answer = { id: message.id, ok: true, bundle: attestor.searchBundle(message.instanceId) }
    } else {
      answer = { id: message.id, ok: true, bundle: attestor.bundle(message.chuteId, message.instanceId) }
    }
  } catch (error) {
    answer = { id: message.id, ok: false, error: error instanceof Error ? error.message : 'verification failed' }
  }
  scope.postMessage(answer)
}
