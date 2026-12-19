/** The app's default chat model (the backend defaults to it too). */
export const DEFAULT_CHAT_MODEL = 'Qwen/Qwen3.6-27B-TEE'

/**
 * The model to switch to when `selected` is not in the catalog, or null when
 * no switch is needed (it's listed, or the catalog hasn't loaded yet).
 * Prefers the default model, else the catalog's first entry.
 */
export function unavailableModelFallback(
  selected: string,
  available: ReadonlyArray<{ id: string }>,
): string | null {
  if (available.length === 0) return null
  if (available.some((model) => model.id === selected)) return null
  return available.some((model) => model.id === DEFAULT_CHAT_MODEL) ? DEFAULT_CHAT_MODEL : available[0].id
}

export function modelUnavailableNotice(missing: string, replacement: string): string {
  return `This chat's model, ${missing}, is no longer available, so ${replacement} is being used instead. You can pick a different model in the chat settings.`
}

/**
 * What to do about the selected model once the catalog is known: null when
 * it's fine, else the replacement plus, at most once per chat, a notice.
 * The swap itself is always quiet outside a chat (page load, browsing):
 * the notice only appears inside a chat whose model is the missing one,
 * either its own saved model or the account default it runs on. `notified`
 * holds the chats already told (see `loadModelFallbackNotices` to keep it
 * across reloads, so refreshing or reopening the chat doesn't repeat it).
 */
export function planModelFallback(params: {
  selected: string
  available: ReadonlyArray<{ id: string }>
  /** The open chat, if any. */
  chatId: string | null | undefined
  /** The open chat's saved model, if it has one. */
  chatModel: string | null | undefined
  /** The account's default model, if set. */
  defaultModel: string | null | undefined
  notified: Set<string>
}): { replacement: string; notice: string | null } | null {
  const { selected, available, chatId, chatModel, defaultModel, notified } = params
  const replacement = unavailableModelFallback(selected, available)
  if (!replacement) return null
  if (!chatId || !selected || selected !== (chatModel || defaultModel)) return { replacement, notice: null }
  const key = `${chatId}|${selected}`
  if (notified.has(key)) return { replacement, notice: null }
  notified.add(key)
  return { replacement, notice: modelUnavailableNotice(selected, replacement) }
}

const NOTICES_KEY = (userId: string) => `chutes_chat_model_fallback_notices:${userId}`
const MAX_REMEMBERED_NOTICES = 200

/** Chats this user was already told about, on this device. */
export function loadModelFallbackNotices(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(NOTICES_KEY(userId))
    const ids: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveModelFallbackNotices(userId: string, notified: Set<string>): void {
  try {
    localStorage.setItem(NOTICES_KEY(userId), JSON.stringify([...notified].slice(-MAX_REMEMBERED_NOTICES)))
  } catch {
    // storage unavailable: the notice may show again after a reload
  }
}
