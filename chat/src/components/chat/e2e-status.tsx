import React from 'react'
import { Download, Lock, LockOpen, ShieldCheck } from 'lucide-react'
import { auth } from '@/lib/auth'
import type { E2ERecord } from '@/lib/message-payload'
import type { Message, ModelInfo } from '@/lib/types'
import type { InstanceVerdict } from '@/lib/e2e/attest-types'
import { evidenceBundle } from '@/lib/e2e/attest-client'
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
 *   messages to run the model; the chat is still stored encrypted.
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
  strong: 'Verified: TEE VM image 1.6.0, key bound to the model’s workload',
  vm: 'Verified: key bound to an attested TEE VM',
}

function ago(ms: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`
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
export function E2EStatusLine({ model, info }: { model: string | null | undefined; info?: Pick<ModelInfo, 'confidential_compute'> | null }) {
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
          ? 'Not end-to-end encrypted: the model’s servers can read this chat. Chats are stored encrypted. Replies are billed to your Chutes balance.'
          : 'Chats are encrypted in this browser before they are stored. Replies are billed to your Chutes balance.'}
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

export function VerificationDrawer({ isOpen, onClose, model, verdict }: { isOpen: boolean; onClose: () => void; model: string; verdict: InstanceVerdict | null }) {
  const [downloading, setDownloading] = React.useState(false)
  const [strict, setStrict] = React.useState(() => bufferedRepliesEnabled())
  const download = async () => {
    if (!verdict) return
    setDownloading(true)
    try {
      const bundle = await evidenceBundle(verdict.chuteId, verdict.instanceId)
      if (!bundle) return
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `e2e-evidence-${verdict.instanceId}.json`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } finally {
      setDownloading(false)
    }
  }
  return (
    <Modal isOpen={isOpen} onClose={onClose} title="End-to-end encryption" testId="e2e-drawer" className="max-w-xl">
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
              {verdict.gpuMode ? ` (${verdict.gpuMode})` : ''}
            </dd>
            <dt className="text-muted">Evidence</dt>
            <dd>
              {verdict.bucket !== null ? `${clock(verdict.bucket * 300_000)}–${clock((verdict.bucket + 1) * 300_000)}, verified ` : 'Verified '}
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
          {verdict ? (
            <SmallButton variant="secondary" disabled={downloading} onClick={() => void download()}>
              <Download className="mr-1 h-3.5 w-3.5" /> Download evidence
            </SmallButton>
          ) : null}
          <SmallButton variant="primary" onClick={onClose}>Close</SmallButton>
        </div>
      </div>
    </Modal>
  )
}

function recordTitle(record: E2ERecord): string {
  return [
    `End-to-end encrypted · ${LEVEL_TEXT[record.level]}`,
    `Instance ${record.instance_id}`,
    record.measurement ? `Measurement ${record.measurement}` : null,
    record.gpus ? `NVIDIA: ${record.gpus.attested} of ${record.gpus.total} GPUs attested` : null,
    `Verified ${new Date(record.verified_at).toLocaleString()}`,
  ].filter(Boolean).join('\n')
}

/** A reply's label: end-to-end encrypted (with what served it), or stored encrypted. */
export function E2EMessageBadge({ message }: { message: Pick<Message, 'sender' | 'e2e' | 'content' | 'images'> }) {
  if (message.sender !== 'assistant') return null
  const record = message.e2e
  if (record) {
    return (
      <span className={cn('mono-meta inline-flex items-center gap-1')} title={recordTitle(record)} data-testid="e2e-badge" data-level={record.level}>
        {record.level === 'strong' ? <ShieldCheck className="h-3 w-3" aria-hidden="true" /> : <Lock className="h-3 w-3" aria-hidden="true" />}
        E2E{record.level === 'strong' ? ' · strong' : ''}
      </span>
    )
  }
  if (!e2eSessionOn() || (!message.content && !message.images?.length)) return null
  return (
    <span className="mono-meta inline-flex items-center gap-1" title="Not end-to-end encrypted. Stored encrypted." data-testid="stored-badge">
      <LockOpen className="h-3 w-3" aria-hidden="true" /> stored encrypted
    </span>
  )
}
