import type { ImageModel } from './api'
import type { ModelInfo } from './types'

/**
 * `https://chat.chutes.ai/?model=<id>`: start a new chat with that model (chutes.ai's "Chat with this model" links).
 *
 * The id is the one the model lists use: a chat model's id (its llm.chutes.ai model ID; its chute ID is accepted too),
 * or an image model's id (its chute slug is accepted too), which opens image mode with that model. Anything else, or a
 * model the lists don't have, leaves the default model: no error and no page of its own.
 *
 * The request has to outlive the way to the chat: a sign-in (a top-level navigation to the Chutes IdP and back to
 * /auth/callback/), the PIN setup or unlock. So the app takes the parameter off the address on the first page load
 * (root.tsx), keeps it in this tab's sessionStorage for 30 minutes, and the chat app uses it once, when it shows a new
 * chat (components/chat/chat-app.tsx). Only the `model` parameter is removed; the rest of the query (utm_* and so on)
 * stays. The value is only compared with the ids of the model lists, never shown or sent anywhere.
 *
 * It is not a secret (a public model id the user picked), so a sign-out doesn't clear it: the bootstrap's sign-out of a
 * session that ended elsewhere (lib/encryption-bootstrap.ts) runs right before the sign-in it must survive.
 */

export const MODEL_PARAM = 'model'
const STORAGE_KEY = 'chutes_chat_requested_model'
export const REQUESTED_MODEL_TTL_MS = 30 * 60 * 1000
/** Model ids, chute ids and slugs: no spaces, quotes or markup. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/

interface StoredRequest {
  model: string
  at: number
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
}

/** The parameter's value when it can be a model id, else null. */
export function requestedModelParam(value: string | null | undefined): string | null {
  const model = value?.trim()
  return model && MODEL_ID.test(model) ? model : null
}

/**
 * On the app's first load: a `?model=` on the chat's own page (`/`) is kept for the chat app and removed from the
 * address (and this history entry). Other pages ignore it.
 */
export function captureRequestedModel(): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (url.pathname !== '/' || !url.searchParams.has(MODEL_PARAM)) return
  const model = requestedModelParam(url.searchParams.get(MODEL_PARAM))
  url.searchParams.delete(MODEL_PARAM)
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  // A link to a chat (`?c=`) opens that chat: the model request is for a new one.
  if (!model || url.searchParams.has('c')) return
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify({ model, at: Date.now() } satisfies StoredRequest))
  } catch {
    // Storage unavailable: the chat opens with the default model.
  }
}

/** The pending request (removed as it is read), or null; an expired or malformed one is dropped. */
export function takeRequestedModel(): string | null {
  const store = storage()
  let raw: string | null = null
  try {
    raw = store?.getItem(STORAGE_KEY) ?? null
    store?.removeItem(STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<StoredRequest>
    if (typeof value.at !== 'number' || Date.now() - value.at > REQUESTED_MODEL_TTL_MS || value.at > Date.now() + 60_000) return null
    return requestedModelParam(value.model)
  } catch {
    return null
  }
}

export type ResolvedModel =
  | { kind: 'chat'; id: string }
  | { kind: 'image'; model: ImageModel }

type ChatModel = Pick<ModelInfo, 'id'> & { chute_id?: string | null }

/**
 * Which listed model a request names: a chat model by id or chute ID, else an image model by id or slug (its
 * generation entry first: one chute can be listed to generate and to edit). Exact first, then ignoring case. Null when
 * neither list has it.
 */
export function resolveRequestedModel(
  requested: string,
  chatModels: ReadonlyArray<ChatModel>,
  imageModels: ReadonlyArray<ImageModel> = [],
): ResolvedModel | null {
  for (const same of [(a: string, b: string) => a === b, (a: string, b: string) => a.toLowerCase() === b.toLowerCase()]) {
    const chat = chatModels.find((model) => same(model.id, requested) || (!!model.chute_id && same(model.chute_id, requested)))
    if (chat) return { kind: 'chat', id: chat.id }
    const images = imageModels.filter((model) => same(model.id, requested) || (!!model.slug && same(model.slug, requested)))
    const image = images.find((model) => model.kind === 'generate') ?? images[0]
    if (image) return { kind: 'image', model: image }
  }
  return null
}
