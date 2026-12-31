import React from 'react'
import { Download, Lock, LockOpen, ShieldCheck } from 'lucide-react'
import { auth } from '@/lib/auth'
import type { E2ERecord, SearchVmRecord } from '@/lib/message-payload'
import type { Message, ModelInfo } from '@/lib/types'
import type { InstanceVerdict, SearchVerdict } from '@/lib/e2e/attest-types'
import { evidenceBundle, searchEvidenceBundle } from '@/lib/e2e/attest-client'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { isIncognitoChatId } from '@/lib/incognito'
import { b64decode, sha256Hex } from '@/lib/e2e/bytes'
import { SEARCH_PINS } from '@/lib/websearch/pin'
import { lastSearchVerdict, onSearchVerdict, searchVerdictVersion } from '@/lib/websearch/served'
import { currentVerdict, instancesVersion, onInstancesChange, prefetch } from '@/lib/e2e/instances'
import { e2eChuteFor } from '@/lib/e2e/models'
import { lastServedVerdict, onServedVerdict, servedVersion } from '@/lib/e2e/served'
import { Modal, SmallButton, Switch, cn } from '../ui'
import { bufferedRepliesEnabled, setBufferedReplies } from '@/lib/e2e/strict'

/**
 * End-to-end encrypted inference in the UI: the composer's status line, the verification drawer and each reply's
 * badge. The wording states what the checks establish and nothing more.
 *
 * - `e2e`: the session runs inference in the browser and the model has a chute in the bundle: every message of the
 *   chat goes end-to-end encrypted to an instance whose key the browser verified.
 * - `stored`: a model the catalog lists as not TEE, or a session without E2E inference: the server reads the
 *   messages to run the model; the chat is still stored encrypted (an incognito chat is not stored, and its lines say
 *   only how the model runs).
 */

export type ChatPrivacy = 'e2e' | 'stored' | 'unsupported'

export function e2eSessionOn(): boolean {
  return auth.getUser()?.e2e_inference === true
}

/**
 * `unsupported`: a model the catalog says is TEE but this release has no chute for; it is never sent in plaintext
 * (lib/api.ts e2eRouteFor refuses it).
 */
export function chatPrivacy(model: string | null | undefined, info?: Pick<ModelInfo, 'confidential_compute'> | null): ChatPrivacy {
  if (!e2eSessionOn()) return 'stored'
  if (e2eChuteFor(model)) return 'e2e'
  // Without its catalog entry the model's kind is unknown, and the send path refuses it (lib/api.ts e2eRouteFor).
  return !info || info.confidential_compute === true ? 'unsupported' : 'stored'
}

/** A verdict that still admits sending (verified and not past its validity). */
function live(verdict: InstanceVerdict | null): verdict is InstanceVerdict {
  return Boolean(verdict?.verified && verdict.validUntil && verdict.validUntil > Date.now())
}

const LEVEL_TEXT: Record<'strong' | 'vm', string> = {
  strong: 'Verified: TEE VM image 1.6.0 or later, key bound to the model’s workload',
  vm: 'Verified: key bound to an attested TEE VM',
}

function ago(ms: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`
}

function day(ms: number): string {
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function gpuText(gpus: { attested: number; total: number } | null | undefined, mode: string | null | undefined): string {
  if (!gpus) return mode ? `NVIDIA ${mode}` : 'NVIDIA'
  const counted = gpus.attested === gpus.total ? `${gpus.attested} GPU${gpus.attested === 1 ? '' : 's'}` : `${gpus.attested} of ${gpus.total} GPUs`
  return `NVIDIA ${counted} attested`
}

function subscribe(listener: () => void): () => void {
  const offServed = onServedVerdict(listener)
  const offInstances = onInstancesChange(listener)
  return () => {
    offServed()
    offInstances()
  }
}

/** Both stores' versions, so the verdict below is recomputed whenever either changes. */
const versionOf = () => servedVersion() * 1_000_003 + instancesVersion()

/** The verdict to show for a chute (`version` keys the computation to the stores' state). */
function verdictFor(chuteId: string | null, _version: number): InstanceVerdict | null {
  if (!chuteId) return null
  const served = lastServedVerdict(chuteId)
  if (live(served)) return served
  const current = currentVerdict(chuteId)
  return live(current) ? current : null
}

/** The verdict to show for a model: the one the last reply used, else a verified listed instance. */
function useVerdict(model: string | null | undefined): InstanceVerdict | null {
  const chuteId = e2eChuteFor(model)
  const version = React.useSyncExternalStore(subscribe, versionOf, versionOf)
  // A clock tick, so "verified N min ago" and an expired verdict update.
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    if (!chuteId || !e2eSessionOn()) return
    // Warm the listing and verification so the first send rarely waits on it.
    void prefetch(chuteId, model ?? '')
    const timer = setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(timer)
  }, [chuteId, model])
  return verdictFor(chuteId, version + tick)
}

/** The composer's footer line for the selected model, with the drawer behind "Details". */
export function E2EStatusLine({ model, info, incognito = false }: {
  model: string | null | undefined
  info?: Pick<ModelInfo, 'confidential_compute'> | null
  /** The open chat is incognito (not stored). */
  incognito?: boolean
}) {
  const privacy = chatPrivacy(model, info)
  const verdict = useVerdict(privacy === 'e2e' ? model : null)
  const [open, setOpen] = React.useState(false)
  if (privacy === 'unsupported') {
    return (
      <span data-testid="e2e-status" data-privacy="unsupported">
        This model can’t be used in this version of Chutes Chat. Reload the page or pick another model.
      </span>
    )
  }
  if (privacy === 'stored') {
    return (
      <span data-testid="e2e-status" data-privacy="stored">
        {e2eSessionOn()
          ? (incognito
              ? 'Not end-to-end encrypted: the model’s servers can read this chat. Replies are billed to your Chutes balance.'
              : 'Not end-to-end encrypted: the model’s servers can read this chat. Chats are stored encrypted. Replies are billed to your Chutes balance.')
          : (incognito
              ? 'Not end-to-end encrypted: the model’s servers can read this chat. Replies are billed to your Chutes balance.'
              : 'Chats are encrypted in this browser before they are stored. Replies are billed to your Chutes balance.')}
      </span>
    )
  }
  return (
    <span data-testid="e2e-status" data-privacy="e2e" data-level={verdict ? verdict.level ?? '' : ''}>
      <Lock className="mr-1 inline h-3 w-3 align-[-1px]" aria-hidden="true" />
      {verdict
        ? <>End-to-end encrypted to a verified TEE instance · verified {ago(verdict.verifiedAt)} · Intel TDX + {gpuText(verdict.gpus, verdict.gpuMode)}</>
        : 'End-to-end encrypted: messages go only to a TEE instance this browser has verified'}
      {' · '}
      <button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => setOpen(true)} data-testid="e2e-details">
        Details
      </button>
      <VerificationDrawer isOpen={open} onClose={() => setOpen(false)} model={model ?? ''} verdict={verdict} />
    </span>
  )
}

/** Search VMs shown at most in the drawer (the open chat's most recent first). */
const MAX_SEARCH_VMS_SHOWN = 4

/** The search VMs the open chat's replies used, the most recent record per VM first (all of them: the download has every one). */
function chatSearchVms(nodes: Iterable<{ message: Pick<Message, 'search_vms'> }>): SearchVmRecord[] {
  const latest = new Map<string, SearchVmRecord>()
  for (const node of nodes) {
    for (const record of node.message.search_vms ?? []) {
      const key = `${record.endpoint_id}/${record.instance_id}`
      const known = latest.get(key)
      if (!known || Date.parse(record.verified_at) > Date.parse(known.verified_at)) latest.set(key, record)
    }
  }
  return [...latest.values()].sort((a, b) => Date.parse(b.verified_at) - Date.parse(a.verified_at))
}

/** The open chat's search VM records, and this chat's last search VM check in this tab when it did not pass. */
function useSearchVms(): { records: SearchVmRecord[]; refused: SearchVerdict | null } {
  const graphVersion = useMessageGraphStore((s) => s.graphVersion)
  const chatId = useMessageGraphStore((s) => s.chatId)
  const version = React.useSyncExternalStore(onSearchVerdict, searchVerdictVersion, searchVerdictVersion)
  return React.useMemo(() => {
    void graphVersion
    void version
    const records = chatId ? chatSearchVms(useMessageGraphStore.getState().nodes.values()) : []
    const last = lastSearchVerdict()
    const newest = records[0] ? Date.parse(records[0].verified_at) : 0
    const refused = last && last.chatId === chatId && !last.verdict.verified && last.verdict.verifiedAt > newest ? last.verdict : null
    return { records, refused }
  }, [chatId, graphVersion, version])
}

/** Why a search VM did not pass, in words (the verifier's code is in the evidence download). */
function refusedText(code: string): string {
  switch (code) {
    case 'quote_invalid':
    case 'debug':
    case 'tcb':
      return 'Intel’s attestation of the VM did not pass'
    case 'binding':
      return 'the VM’s quote does not bind this browser’s challenge and the listed key'
    case 'machine_type':
    case 'image':
      return 'the VM’s machine type or image is not one this release accepts'
    case 'measurements_unsigned':
    case 'measurements_unmatched':
      return 'the VM’s registers match no measurement document signed by the pinned key'
    default:
      return 'the VM’s listing or attestation answer did not pass the check'
  }
}

const short = (hexText: string | undefined, length = 16) => (hexText ? `${hexText.slice(0, length)}…` : '—')

let pinnedFingerprints: Promise<Set<string>> | null = null

/** The fingerprints (SHA-256 of the 32 raw bytes) of the measurement keys this build pins; null until computed. */
function usePinnedKeyFingerprints(): Set<string> | null {
  const [fingerprints, setFingerprints] = React.useState<Set<string> | null>(null)
  React.useEffect(() => {
    let live = true
    pinnedFingerprints ??= Promise.all(SEARCH_PINS.measurementKeys.map((key) => sha256Hex(b64decode(key)))).then((list) => new Set(list))
    void pinnedFingerprints.then((set) => {
      if (live) setFingerprints(set)
    }, () => {})
    return () => {
      live = false
    }
  }, [])
  return fingerprints
}

/** Which key signed the record's document: this build's pinned key, or (after a key rotation) the key it names. */
function signerText(record: SearchVmRecord, pinned: Set<string> | null): string {
  const fingerprint = record.measurement_key_sha256
  if (!fingerprint) return 'a signed measurement document'
  if (pinned?.has(fingerprint)) return 'a measurement document signed by the pinned key'
  return `a measurement document signed by key ${short(fingerprint)}`
}

function SearchVmDetails({ record, pinned }: { record: SearchVmRecord; pinned: Set<string> | null }) {
  return (
    <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 text-xs" data-testid="search-vm-verdict">
      <dt className="text-muted">Result</dt>
      <dd className="text-fg">Verified: the VM’s registers match {signerText(record, pinned)}</dd>
      <dt className="text-muted">Instance</dt>
      <dd className="font-mono break-all">{record.instance_id}</dd>
      <dt className="text-muted">Measurement</dt>
      <dd>
        <span className="font-mono">{short(record.document_sha256)}</span>, entry {record.entry_index} ({record.machine_type})
        {record.mrtd ? <><br />MRTD <span className="font-mono">{short(record.mrtd)}</span></> : null}
        {record.rtmr0 ? <><br />RTMR0 <span className="font-mono">{short(record.rtmr0)}</span></> : null}
      </dd>
      <dt className="text-muted">Image</dt>
      <dd className="font-mono break-all">{record.image_sha256}</dd>
      <dt className="text-muted">Measurement key</dt>
      <dd className="font-mono break-all">{record.measurement_key_sha256 ?? '—'}</dd>
      <dt className="text-muted">Intel TCB</dt>
      <dd>{record.tcb ?? '—'}</dd>
      <dt className="text-muted">Verified</dt>
      <dd>{new Date(record.verified_at).toLocaleString()}</dd>
    </dl>
  )
}

/** The web search VMs this chat's replies searched through, as verified before each query was sent. */
function SearchVmSection({ records, refused }: { records: SearchVmRecord[]; refused: SearchVerdict | null }) {
  const pinned = usePinnedKeyFingerprints()
  if (records.length === 0 && !refused) return null
  return (
    <section className="space-y-2 border-t border-border pt-3" data-testid="search-vms">
      <h3 className="text-sm text-fg">Web search</h3>
      <p className="text-xs">
        Searches go end-to-end encrypted to a search VM in Intel TDX. Your browser checked each VM’s attestation before
        sending it a query.
      </p>
      {refused ? (
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 text-xs" data-testid="search-vm-refused">
          <dt className="text-muted">Result</dt>
          <dd className="text-fg">Not verified: {refusedText(refused.code)}. No query was sent to it.</dd>
          <dt className="text-muted">Instance</dt>
          <dd className="font-mono break-all">{refused.instanceId}</dd>
          <dt className="text-muted">Checked</dt>
          <dd>{new Date(refused.verifiedAt).toLocaleString()}</dd>
        </dl>
      ) : null}
      {records.slice(0, MAX_SEARCH_VMS_SHOWN).map((record) => <SearchVmDetails key={`${record.endpoint_id}/${record.instance_id}`} record={record} pinned={pinned} />)}
      {records.length > MAX_SEARCH_VMS_SHOWN ? <p className="text-xs text-muted">The evidence download lists all {records.length}.</p> : null}
    </section>
  )
}

export function VerificationDrawer({ isOpen, onClose, model, verdict }: { isOpen: boolean; onClose: () => void; model: string; verdict: InstanceVerdict | null }) {
  return (
    <Modal isOpen={isOpen} onClose={onClose} title="End-to-end encryption" testId="e2e-drawer" className="max-w-xl">
      {isOpen ? <DrawerBody onClose={onClose} model={model} verdict={verdict} /> : null}
    </Modal>
  )
}

function DrawerBody({ onClose, model, verdict }: { onClose: () => void; model: string; verdict: InstanceVerdict | null }) {
  const [downloading, setDownloading] = React.useState(false)
  const [strict, setStrict] = React.useState(() => bufferedRepliesEnabled())
  const search = useSearchVms()
  const searchShown = search.records.length > 0 || search.refused !== null
  const download = async () => {
    if (!verdict && !searchShown) return
    setDownloading(true)
    try {
      const bundle = verdict ? await evidenceBundle(verdict.chuteId, verdict.instanceId) : null
      // Each search VM: this tab's full record of its last verification, or what the reply stored about it.
      const instances = [...(search.refused ? [search.refused.instanceId] : []), ...search.records.map((record) => record.instance_id)]
      const webSearch = (await Promise.all([...new Set(instances)].map(async (instanceId) => {
        const full = await searchEvidenceBundle(instanceId)
        if (full) return full
        const record = search.records.find((item) => item.instance_id === instanceId)
        return record ? { format: 'chutes-chat.search-vm-record.v1', record } : null
      }))).filter((item) => item !== null)
      if (!bundle && webSearch.length === 0) return
      const contents = { ...(bundle ?? {}), ...(webSearch.length ? { web_search: webSearch } : {}) }
      const url = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `e2e-evidence-${verdict?.instanceId ?? 'web-search'}.json`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } finally {
      setDownloading(false)
    }
  }
  return (
    <div className="space-y-4 px-5 py-4 text-sm text-reading">
      <p>
        Messages in this chat are encrypted in your browser to a {model} instance running in a TEE (Intel TDX and NVIDIA
        GPUs). Your browser verified the instance’s attestation before sending anything. Our servers and the Chutes API
        relay only ciphertext.
      </p>
      {verdict ? (
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 text-xs" data-testid="e2e-verdict">
          <dt className="text-muted">Result</dt>
          <dd className="text-fg">{verdict.verified && verdict.level ? LEVEL_TEXT[verdict.level] : `Not verified (${verdict.code})`}</dd>
          <dt className="text-muted">Instance</dt>
          <dd className="font-mono break-all">{verdict.instanceId}</dd>
          <dt className="text-muted">Measurement</dt>
          <dd>{verdict.measurement ? `${verdict.measurement.name} (${verdict.measurement.version})` : '—'}</dd>
          <dt className="text-muted">Key binding</dt>
          <dd>{verdict.layout === 'bound' ? 'Bound to the workload (chute, launch config and image digest)' : verdict.layout === 'unbound' ? 'Bound to the attested VM (VM image before 1.6.0)' : '—'}</dd>
          {verdict.verified && verdict.workload ? (<>
            <dt className="text-muted">Workload</dt>
            <dd className="font-mono break-all">{verdict.workload.image_digest}{verdict.imageDigestPinned ? ' (pinned to the listed version)' : ''}</dd>
          </>) : null}
          <dt className="text-muted">Intel TCB</dt>
          <dd>{verdict.tcbStatus ?? '—'}</dd>
          <dt className="text-muted">GPUs</dt>
          <dd data-testid="e2e-gpus">
            {verdict.gpus ? `${verdict.gpus.attested} of ${verdict.gpus.total} GPUs attested by NVIDIA` : '—'}
            {/* The verifier's mode for a single H100 or H200 is the word "none". */}
            {verdict.gpuMode && verdict.gpuMode !== 'none' ? ` (${verdict.gpuMode})` : ''}
          </dd>
          <dt className="text-muted">Evidence</dt>
          <dd>
            {verdict.bucket !== null ? `${day(verdict.bucket * 300_000)}, ${clock(verdict.bucket * 300_000)}–${clock((verdict.bucket + 1) * 300_000)}, verified ` : 'Verified '}
            {ago(verdict.verifiedAt)}
          </dd>
          {verdict.validUntil ? (<>
            <dt className="text-muted">Valid until</dt>
            <dd>{new Date(verdict.validUntil).toLocaleTimeString()}</dd>
          </>) : null}
          <dt className="text-muted">Verifier</dt>
          <dd className="break-all">{verdict.verifier}</dd>
        </dl>
      ) : (
        <p className="text-muted" data-testid="e2e-verdict-pending">No instance verified yet. The first message verifies one before anything is sent.</p>
      )}
      <SearchVmSection records={search.records} refused={search.refused} />
      {verdict?.checks ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-fg">Each check</summary>
          <ul className="mt-2 space-y-1">
            {Object.entries(verdict.checks).map(([id, check]) => (
              <li key={id}><span className="font-mono">{id}</span> {check.result}: {check.detail}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="border-t border-border pt-3">
        <Switch
          id="e2e-strict"
          label="Strict mode"
          description="Wait for each complete reply, sealed as one answer, so no part of it can be dropped or reordered unnoticed. Applies in this browser."
          checked={strict}
          onChange={(on) => {
            setBufferedReplies(on)
            setStrict(on)
          }}
        />
      </div>
      <div className="flex justify-end gap-2">
        {verdict || searchShown ? (
          <SmallButton variant="secondary" disabled={downloading} onClick={() => void download()}>
            <Download className="mr-1 h-3.5 w-3.5" /> Download evidence
          </SmallButton>
        ) : null}
        <SmallButton variant="primary" onClick={onClose}>Close</SmallButton>
      </div>
    </div>
  )
}

function recordTitle(record: E2ERecord, searchVms: SearchVmRecord[] = []): string {
  return [
    `End-to-end encrypted · ${LEVEL_TEXT[record.level]}`,
    `Instance ${record.instance_id}`,
    record.measurement ? `Measurement ${record.measurement}` : null,
    record.gpus ? `NVIDIA: ${record.gpus.attested} of ${record.gpus.total} GPUs attested` : null,
    `Verified ${new Date(record.verified_at).toLocaleString()}`,
    ...searchVms.map((vm) => `Web search: VM ${vm.instance_id}, image ${short(vm.image_sha256, 12)}, verified ${new Date(vm.verified_at).toLocaleString()}`),
  ].filter(Boolean).join('\n')
}

/**
 * A reply's label: end-to-end encrypted (with what served it, and the search VMs its turn used), or stored encrypted
 * (in an incognito chat, which is not stored: not end-to-end encrypted).
 */
export function E2EMessageBadge({ message }: { message: Pick<Message, 'sender' | 'e2e' | 'search_vms' | 'content' | 'images'> & Partial<Pick<Message, 'chatId'>> }) {
  if (message.sender !== 'assistant') return null
  const record = message.e2e
  if (record) {
    return (
      <span className={cn('mono-meta inline-flex items-center gap-1')} title={recordTitle(record, message.search_vms)} data-testid="e2e-badge" data-level={record.level}>
        {record.level === 'strong' ? <ShieldCheck className="h-3 w-3" aria-hidden="true" /> : <Lock className="h-3 w-3" aria-hidden="true" />}
        E2E{record.level === 'strong' ? ' · strong' : ''}
      </span>
    )
  }
  if (!e2eSessionOn() || (!message.content && !message.images?.length)) return null
  if (isIncognitoChatId(message.chatId)) {
    return (
      <span className="mono-meta inline-flex items-center gap-1" title="Not end-to-end encrypted." data-testid="stored-badge">
        <LockOpen className="h-3 w-3" aria-hidden="true" /> not end-to-end encrypted
      </span>
    )
  }
  return (
    <span className="mono-meta inline-flex items-center gap-1" title="Not end-to-end encrypted. Stored encrypted." data-testid="stored-badge">
      <LockOpen className="h-3 w-3" aria-hidden="true" /> stored encrypted
    </span>
  )
}
