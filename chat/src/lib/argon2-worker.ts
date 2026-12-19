/// <reference lib="webworker" />

// The dedicated Argon2id worker (lib/argon2.ts starts one per derivation
// and terminates it afterwards, which also frees the 64 MiB of WebAssembly
// memory that held the PIN-derived key). Bundled by Vite as a module
// worker and served from this origin: its script response carries the
// static CSP (lib/csp.ts, set by chat/worker/index.ts), whose 'wasm-unsafe-eval' lets
// hash-wasm compile its WebAssembly here.

import { ARGON2_WORKER_READY, handleArgon2Request, type Argon2Request } from './argon2-derive'

const scope = self as unknown as DedicatedWorkerGlobalScope

scope.onmessage = async (event: MessageEvent<Argon2Request>) => {
  const response = await handleArgon2Request(event.data)
  scope.postMessage(response, response.ok ? [response.key.buffer as ArrayBuffer] : [])
}

scope.postMessage(ARGON2_WORKER_READY)
