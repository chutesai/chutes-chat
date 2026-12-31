/**
 * The structured message payload: the plaintext inside a message's
 * ciphertext.
 *
 *   {"v": 1, "text": "…", "attachments": [...], "images": [...],
 *    "citations": [...], "tools": [...]}
 *
 * Decoding: plaintext that parses as a JSON object with a `v` field is a
 * payload; anything else (a plain-text message) is the whole `text`.
 * Encoding: a message with anything besides text is JSON. A text-only
 * message stays plain text, unless the text itself would decode as a
 * payload, in which case it's wrapped so it round-trips.
 *
 * The server never sees any of this: file references, citations and tool
 * status live only inside the ciphertext.
 */

export const PAYLOAD_VERSION = 1

/** `video`: generated videos only (files, never attachments). */
export type AttachmentKind = 'image' | 'text' | 'pdf' | 'video'

/** A file the user attached to a message. */
export interface MessageAttachment {
  file_id: string
  name: string
  mime: string
  size: number
  kind: AttachmentKind
  width?: number
  height?: number
  /**
   * The encrypted thumbnail's file id (images and PDFs): an optional extra
   * so the chat renders thumbnails without decrypting the full file.
   */
  thumbnail_id?: string
}

/**
 * An image the model generated (image mode or the generate_image tool), or
 * a generated video (video mode): a video has a `video/*` `mime` and the
 * choices it was made with, so Regenerate can repeat them.
 */
export interface MessageImage {
  file_id: string
  prompt: string
  model: string
  width?: number
  height?: number
  /** The attachment this image edited. */
  edit_of?: string
  /** Extra (see MessageAttachment.thumbnail_id). */
  thumbnail_id?: string
  /** Extra: the image's MIME type, for downloads. */
  mime?: string
  /** Videos: the length in seconds, the resolution and the aspect ratio asked for. */
  duration?: number
  resolution?: string
  aspect_ratio?: string
  sound?: boolean
  /** What the video cost, in USD. */
  charge?: number
  /** Its size in bytes: a large one is loaded only when it is asked for. */
  size?: number
}

/** Whether a generated item is a video. */
export function isGeneratedVideo(item: Pick<MessageImage, 'mime'>): boolean {
  return Boolean(item.mime?.startsWith('video/'))
}

export interface Citation {
  url: string
  title?: string
  snippet?: string
}

export type ToolType = 'web_search' | 'generate_image' | 'generate_video'
/** `running` exists only in memory while a reply streams; stored as done/error. */
export type ToolStatus = 'running' | 'done' | 'error'

export interface ToolRecord {
  type: ToolType
  /** The search query, or the image prompt. */
  query?: string
  status: ToolStatus
  /** Why it failed (a sentence from the server). */
  error?: string
}

/**
 * A message copied from a shared chat: when it was originally sent.
 * The copy is stored with the import time; the original time stays here,
 * inside the ciphertext, where the server can't see or act on it.
 */
export interface ImportedFrom {
  created_at: string
}

/**
 * What served a reply that ran end-to-end encrypted (lib/e2e): the instance and the verdict the browser reached on its
 * key before it encrypted to it. Inside the ciphertext only. `level`: `strong` is VM
 * image 1.6.0 or later with the key bound to the workload; `vm` binds the key to an attested VM.
 */
export interface E2ERecord {
  protocol: 'v1'
  level: 'strong' | 'vm'
  chute_id: string
  instance_id: string
  verified_at: string
  /** The matched measurement row, `name (version)`. */
  measurement?: string
  layout?: 'bound' | 'unbound'
  gpu_mode?: string
  /** GPUs NVIDIA attested for the instance, of the VM's (its measurement row). */
  gpus?: { attested: number; total: number }
  tcb?: string
  /** sha256 of the evidence entry the verdict was reached on. */
  evidence_sha256?: string
  verifier?: string
}

/**
 * A web search VM a reply's turn searched through (lib/websearch), as verified before the query was sealed to it:
 * the endpoint and instance, the measurement document and entry its registers matched, the key that signed the
 * document, the image and Intel's TCB status. Only a verified VM is ever used, so every record is a pass.
 */
export interface SearchVmRecord {
  endpoint_id: string
  instance_id: string
  verified_at: string
  /** sha256 of the signed measurement document, the matched entry's index and its machine type. */
  document_sha256: string
  entry_index: number
  machine_type: string
  /** The VM image the document names (the listing's `vm.image_sha256`). */
  image_sha256: string
  /** SHA-256 of the 32-byte Ed25519 key that signed the document, lower hex. */
  measurement_key_sha256?: string
  /** The quote's MRTD and RTMR0, lower hex. */
  mrtd?: string
  rtmr0?: string
  tcb?: string
  verifier?: string
}

/** At most this many search VM records per reply (one per VM used in the turn). */
export const MAX_SEARCH_VM_RECORDS = 8

/** Everything a message carries besides its text. */
export interface MessageExtras {
  attachments?: MessageAttachment[]
  images?: MessageImage[]
  citations?: Citation[]
  tools?: ToolRecord[]
  imported?: ImportedFrom
  e2e?: E2ERecord
  search_vms?: SearchVmRecord[]
}

export interface MessagePayload extends MessageExtras {
  v: number
  text: string
}

/** The decoded fields, as a graph `Message` carries them (`content` = text). */
export interface DecodedMessageContent extends MessageExtras {
  content: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const num = (value: unknown): number | undefined =>
  (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

function withOptional<T extends object>(base: T, extra: Record<string, unknown>): T {
  const out = { ...base } as Record<string, unknown>
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== '') out[key] = value
  }
  return out as T
}

function sanitizeAttachments(value: unknown): MessageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: MessageAttachment[] = []
  for (const item of value) {
    if (!isObject(item) || !str(item.file_id)) continue
    const kind = item.kind === 'image' || item.kind === 'pdf' || item.kind === 'text' ? item.kind : 'text'
    out.push(withOptional<MessageAttachment>({
      file_id: item.file_id as string,
      name: str(item.name) ?? 'file',
      mime: str(item.mime) ?? 'application/octet-stream',
      size: num(item.size) ?? 0,
      kind,
    }, { width: num(item.width), height: num(item.height), thumbnail_id: str(item.thumbnail_id) }))
  }
  return out.length > 0 ? out : undefined
}

function sanitizeImages(value: unknown): MessageImage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: MessageImage[] = []
  for (const item of value) {
    if (!isObject(item) || !str(item.file_id)) continue
    out.push(withOptional<MessageImage>({
      file_id: item.file_id as string,
      prompt: str(item.prompt) ?? '',
      model: str(item.model) ?? '',
    }, {
      width: num(item.width),
      height: num(item.height),
      edit_of: str(item.edit_of),
      thumbnail_id: str(item.thumbnail_id),
      mime: str(item.mime),
      duration: num(item.duration),
      resolution: str(item.resolution),
      aspect_ratio: str(item.aspect_ratio),
      sound: typeof item.sound === 'boolean' ? item.sound : undefined,
      charge: num(item.charge),
      size: num(item.size),
    }))
  }
  return out.length > 0 ? out : undefined
}

/** Web links only: a `javascript:` (or any other scheme) link from a crafted payload, e.g. a shared chat, never renders. */
const WEB_URL = /^https?:\/\//i

/**
 * Citations as the UI may render them: http(s) links only, unknown fields
 * dropped. Used for stored payloads and for live `/send` frames.
 */
export function sanitizeCitations(value: unknown): Citation[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: Citation[] = []
  for (const item of value) {
    if (!isObject(item) || !str(item.url) || !WEB_URL.test(item.url as string)) continue
    out.push(withOptional<Citation>({ url: item.url as string }, { title: str(item.title), snippet: str(item.snippet) }))
  }
  return out.length > 0 ? out : undefined
}

function sanitizeTools(value: unknown): ToolRecord[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: ToolRecord[] = []
  for (const item of value) {
    if (!isObject(item)) continue
    if (item.type !== 'web_search' && item.type !== 'generate_image' && item.type !== 'generate_video') continue
    const status: ToolStatus = item.status === 'done' || item.status === 'running' ? item.status : 'error'
    out.push(withOptional<ToolRecord>({ type: item.type, status }, { query: str(item.query), error: str(item.error) }))
  }
  return out.length > 0 ? out : undefined
}

function sanitizeImported(value: unknown): ImportedFrom | undefined {
  if (!isObject(value)) return undefined
  const createdAt = str(value.created_at)
  if (!createdAt || createdAt.length > 64 || Number.isNaN(Date.parse(createdAt))) return undefined
  return { created_at: createdAt }
}

const short = (value: unknown, max = 200): string | undefined => {
  const text = str(value)
  return text !== undefined && text.length <= max ? text : undefined
}

export function sanitizeE2ERecord(value: unknown): E2ERecord | undefined {
  if (!isObject(value)) return undefined
  const level = value.level === 'strong' || value.level === 'vm' ? value.level : undefined
  const chuteId = short(value.chute_id, 64)
  const instanceId = short(value.instance_id, 64)
  const verifiedAt = short(value.verified_at, 64)
  if (!level || !chuteId || !instanceId || !verifiedAt || Number.isNaN(Date.parse(verifiedAt))) return undefined
  const gpus = isObject(value.gpus) && num(value.gpus.attested) !== undefined && num(value.gpus.total) !== undefined
    ? { attested: num(value.gpus.attested)!, total: num(value.gpus.total)! }
    : undefined
  return withOptional<E2ERecord>({ protocol: 'v1', level, chute_id: chuteId, instance_id: instanceId, verified_at: verifiedAt }, {
    measurement: short(value.measurement),
    layout: value.layout === 'bound' || value.layout === 'unbound' ? value.layout : undefined,
    gpu_mode: short(value.gpu_mode, 40),
    gpus,
    tcb: short(value.tcb, 40),
    evidence_sha256: typeof value.evidence_sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.evidence_sha256) ? value.evidence_sha256 : undefined,
    verifier: short(value.verifier),
  })
}

const hexOf = (value: unknown, length: number): string | undefined =>
  typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value) ? value : undefined

export function sanitizeSearchVmRecords(value: unknown): SearchVmRecord[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: SearchVmRecord[] = []
  for (const item of value.slice(0, MAX_SEARCH_VM_RECORDS)) {
    if (!isObject(item)) continue
    const endpointId = short(item.endpoint_id, 64)
    const instanceId = short(item.instance_id, 64)
    const verifiedAt = short(item.verified_at, 64)
    const documentSha256 = hexOf(item.document_sha256, 64)
    const imageSha256 = hexOf(item.image_sha256, 64)
    const entryIndex = num(item.entry_index)
    const machineType = short(item.machine_type, 64)
    if (!endpointId || !instanceId || !verifiedAt || Number.isNaN(Date.parse(verifiedAt)) || !documentSha256 || !imageSha256 || !machineType) continue
    if (entryIndex === undefined || !Number.isInteger(entryIndex) || entryIndex < 0) continue
    out.push(withOptional<SearchVmRecord>({
      endpoint_id: endpointId,
      instance_id: instanceId,
      verified_at: verifiedAt,
      document_sha256: documentSha256,
      entry_index: entryIndex,
      machine_type: machineType,
      image_sha256: imageSha256,
    }, {
      measurement_key_sha256: hexOf(item.measurement_key_sha256, 64),
      mrtd: hexOf(item.mrtd, 96),
      rtmr0: hexOf(item.rtmr0, 96),
      tcb: short(item.tcb, 40),
      verifier: short(item.verifier),
    }))
  }
  return out.length > 0 ? out : undefined
}

/** The payload object inside `plaintext`, or null when it is plain text. */
function parseStructured(plaintext: string): MessagePayload | null {
  // Cheap reject: a JSON object starts with "{" (after optional whitespace).
  if (!/^\s*\{/.test(plaintext)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    return null
  }
  if (!isObject(parsed) || !('v' in parsed)) return null
  return {
    v: num(parsed.v) ?? PAYLOAD_VERSION,
    text: str(parsed.text) ?? '',
    attachments: sanitizeAttachments(parsed.attachments),
    images: sanitizeImages(parsed.images),
    citations: sanitizeCitations(parsed.citations),
    tools: sanitizeTools(parsed.tools),
    imported: sanitizeImported(parsed.imported),
    e2e: sanitizeE2ERecord(parsed.e2e),
    search_vms: sanitizeSearchVmRecords(parsed.search_vms),
  }
}

/** Decode a decrypted message plaintext (structured JSON or plain text). */
export function decodeMessagePayload(plaintext: string): MessagePayload {
  return parseStructured(plaintext) ?? { v: PAYLOAD_VERSION, text: plaintext }
}

/** Decode straight into the graph `Message` fields (`content` is the text). */
export function decodeMessageContent(plaintext: string): DecodedMessageContent {
  const payload = decodeMessagePayload(plaintext)
  const out: DecodedMessageContent = { content: payload.text }
  if (payload.attachments) out.attachments = payload.attachments
  if (payload.images) out.images = payload.images
  if (payload.citations) out.citations = payload.citations
  if (payload.tools) out.tools = payload.tools
  if (payload.imported) out.imported = payload.imported
  if (payload.e2e) out.e2e = payload.e2e
  if (payload.search_vms) out.search_vms = payload.search_vms
  return out
}

/** A stored tool status: a tool still "running" when the reply was saved never finished. */
function finalTools(tools: ToolRecord[] | undefined): ToolRecord[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map((tool) => (tool.status === 'running' ? { ...tool, status: 'error' as const } : tool))
}

/** Whether the message carries anything besides text. */
export function hasMessageExtras(extras: MessageExtras): boolean {
  return Boolean(
    extras.attachments?.length || extras.images?.length || extras.citations?.length || extras.tools?.length
      || extras.imported || extras.e2e || extras.search_vms?.length,
  )
}

/** Encode a message for encryption (see the module comment for when it stays plain). */
export function encodeMessagePayload(text: string, extras: MessageExtras = {}): string {
  if (!hasMessageExtras(extras) && parseStructured(text) === null) return text
  const payload: MessagePayload = { v: PAYLOAD_VERSION, text }
  if (extras.attachments?.length) payload.attachments = extras.attachments
  if (extras.images?.length) payload.images = extras.images
  if (extras.citations?.length) payload.citations = extras.citations
  const tools = finalTools(extras.tools)
  if (tools) payload.tools = tools
  if (extras.imported) payload.imported = extras.imported
  if (extras.e2e) payload.e2e = extras.e2e
  if (extras.search_vms?.length) payload.search_vms = extras.search_vms
  return JSON.stringify(payload)
}

/** The extras of a `Message`-like object (for re-encoding after an edit/continue). */
export function extrasOf(message: MessageExtras): MessageExtras {
  const out: MessageExtras = {}
  if (message.attachments?.length) out.attachments = message.attachments
  if (message.images?.length) out.images = message.images
  if (message.citations?.length) out.citations = message.citations
  if (message.tools?.length) out.tools = message.tools
  if (message.imported) out.imported = message.imported
  if (message.e2e) out.e2e = message.e2e
  if (message.search_vms?.length) out.search_vms = message.search_vms
  return out
}

/** Every file id a message references (attachments, generated images, their thumbnails excluded). */
export function referencedFileIds(extras: MessageExtras): string[] {
  const ids = [
    ...(extras.attachments ?? []).map((a) => a.file_id),
    ...(extras.images ?? []).map((i) => i.file_id),
  ]
  return [...new Set(ids.filter(Boolean))]
}

/** An image-mode reply: generated images and no text (regenerate re-runs the image model). */
export function isImageReply(message: MessageExtras & { sender: string; content: string }): boolean {
  return message.sender === 'assistant' && Boolean(message.images?.length) && !message.content.trim()
}

/** A one-line description for previews when a message has no text (attachments / images only). */
export function describeExtras(extras: MessageExtras): string | undefined {
  if (extras.images?.length) {
    const videos = extras.images.filter(isGeneratedVideo).length
    if (videos === extras.images.length) return videos === 1 ? 'Video' : `${videos} videos`
    return extras.images.length === 1 ? 'Image' : `${extras.images.length} images`
  }
  if (extras.attachments?.length) {
    const names = extras.attachments.map((a) => a.name)
    return `Attachment: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`
  }
  return undefined
}
