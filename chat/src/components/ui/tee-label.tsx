import { Lock } from 'lucide-react'
import { cn } from '@/components/ui'
import { auth } from '@/lib/auth'
import { e2eChuteFor } from '@/lib/e2e/models'

/** `unsupported`: a TEE model this build can't reach end-to-end encrypted, so a chat never uses it. */
export type TeeState = 'e2e' | 'tee' | 'unsupported' | 'non-tee'

/**
 * How a text model runs. The catalog says whether it is a TEE model; the bundle's own list decides whether this
 * browser can run it end-to-end encrypted (lib/e2e/models.ts).
 */
export function teeState(model: { id: string; confidential_compute?: boolean | null }): TeeState {
  const e2eOn = auth.getUser()?.e2e_inference === true
  const listed = Boolean(e2eChuteFor(model.id))
  // This browser verifies the instance itself before it sends anything.
  if (e2eOn && listed) return 'e2e'
  if (model.confidential_compute === false) return 'non-tee'
  if (listed || model.confidential_compute === true) return e2eOn ? 'unsupported' : 'tee'
  return 'non-tee'
}

/** The label in words, for a control's accessible name. */
export const TEE_WORDS: Record<TeeState, string> = {
  e2e: 'TEE, end-to-end encrypted',
  tee: 'TEE',
  unsupported: 'TEE, not supported',
  'non-tee': 'Non-TEE',
}

const TITLES: Record<TeeState, string> = {
  e2e: 'TEE · end-to-end encrypted',
  tee: 'TEE',
  unsupported: 'TEE model, not supported in this version of Chutes Chat',
  'non-tee': 'Non-TEE · not end-to-end encrypted',
}

/** The words TEE or Non-TEE beside a model's name, in every picker and for the selected model. */
export function TeeLabel({ state, className }: { state: TeeState; className?: string }) {
  const tee = state !== 'non-tee'
  return (
    <span
      title={TITLES[state]}
      data-testid="tee-label"
      data-tee={state}
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center gap-1 border px-1 font-mono text-[10.5px] font-normal leading-none tracking-[0.02em]',
        tee ? 'border-boundary text-fg' : 'border-border text-muted',
        className,
      )}
    >
      {state === 'e2e' ? <Lock className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" /> : null}
      {tee ? 'TEE' : 'Non-TEE'}
      {state === 'unsupported' ? <span className="text-muted"> · not supported</span> : null}
      {state === 'e2e' ? <span className="sr-only">, end-to-end encrypted</span> : null}
    </span>
  )
}

/** A model's name with the label as text, for the native pickers (their options hold no markup). */
export function nameWithTee(name: string, tee: boolean): string {
  return `${name} · ${tee ? 'TEE' : 'Non-TEE'}`
}
