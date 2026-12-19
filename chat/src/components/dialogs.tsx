import React from 'react'
import { X } from 'lucide-react'
import { Modal, SmallButton, cn, fieldClass } from './ui'

type DialogType = 'error' | 'warning' | 'info'

export interface DialogApi {
  /** A dismissible notice (toast). */
  showAlert: (message: string, options?: { type?: DialogType; title?: string }) => void
  showConfirm: (message: string, options?: { type?: DialogType; title?: string; confirmText?: string }) => Promise<boolean>
  showChoice: (
    message: string,
    choices: { value: string; label: string }[],
    options?: { type?: DialogType; title?: string },
  ) => Promise<string | null>
  /** A single-line text prompt (rename). Resolves null on cancel. */
  showPrompt: (message: string, options?: { title?: string; initialValue?: string; confirmText?: string; maxLength?: number }) => Promise<string | null>
}

interface Toast {
  id: number
  message: string
  type: DialogType
  title?: string
}

type PendingDialog =
  | { kind: 'confirm'; message: string; title?: string; confirmText?: string; type?: DialogType; resolve: (v: boolean) => void }
  | { kind: 'choice'; message: string; title?: string; choices: { value: string; label: string }[]; resolve: (v: string | null) => void }
  | { kind: 'prompt'; message: string; title?: string; initialValue: string; confirmText?: string; maxLength?: number; resolve: (v: string | null) => void }

const DialogContext = React.createContext<DialogApi | null>(null)

const TOAST_MS = 7000

/**
 * Alerts, confirms, choices and prompts for the chat app. The API is stable
 * across renders so it can be handed to `initMessageOperations`.
 */
export function DialogProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([])
  const [pending, setPending] = React.useState<PendingDialog | null>(null)
  const [promptValue, setPromptValue] = React.useState('')
  const nextId = React.useRef(1)

  const dismiss = React.useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id))
  }, [])

  const api = React.useMemo<DialogApi>(() => ({
    showAlert: (message, options) => {
      const id = nextId.current++
      setToasts((list) => [...list.slice(-3), { id, message, type: options?.type ?? 'info', title: options?.title }])
      setTimeout(() => dismiss(id), TOAST_MS)
    },
    showConfirm: (message, options) => new Promise<boolean>((resolve) => {
      setPending({ kind: 'confirm', message, ...options, resolve })
    }),
    showChoice: (message, choices, options) => new Promise<string | null>((resolve) => {
      setPending({ kind: 'choice', message, choices, title: options?.title, resolve })
    }),
    showPrompt: (message, options) => new Promise<string | null>((resolve) => {
      setPromptValue(options?.initialValue ?? '')
      setPending({
        kind: 'prompt', message, title: options?.title, initialValue: options?.initialValue ?? '',
        confirmText: options?.confirmText, maxLength: options?.maxLength, resolve,
      })
    }),
  }), [dismiss])

  const close = (result: boolean | string | null) => {
    if (!pending) return
    if (pending.kind === 'confirm') pending.resolve(result === true)
    else pending.resolve(typeof result === 'string' ? result : null)
    setPending(null)
  }

  return (
    <DialogContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role={toast.type === 'error' ? 'alert' : 'status'}
            className={cn(
              'pointer-events-auto flex items-start gap-2 border border-l-2 bg-elevated px-3 py-2.5 text-sm shadow-[0_14px_32px_-22px_rgb(0_0_0/0.55)]',
              toast.type === 'error' ? 'border-border border-l-danger' : toast.type === 'warning' ? 'border-border border-l-warning' : 'border-border border-l-fg',
            )}
          >
            {/* wrap-anywhere: a long unbroken token (an address, a URL) wraps inside the toast. */}
            <div className="min-w-0 flex-1 wrap-anywhere">
              {toast.title ? <p className="font-medium">{toast.title}</p> : null}
              <p className="text-reading">{toast.message}</p>
            </div>
            <button type="button" aria-label="Dismiss" className="text-muted hover:text-fg" onClick={() => dismiss(toast.id)}>
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        ))}
      </div>
      <Modal isOpen={pending !== null} onClose={() => close(null)} title={pending?.title} testId="app-dialog">
        {pending ? (
          <div className="space-y-4 p-5">
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-reading wrap-anywhere">{pending.message}</p>
            {pending.kind === 'prompt' ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  close(promptValue)
                }}
                className="space-y-4"
              >
                <input
                  autoFocus
                  aria-label={pending.title ?? pending.message}
                  value={promptValue}
                  maxLength={pending.maxLength}
                  onChange={(e) => setPromptValue(e.target.value)}
                  className={cn('h-10 w-full px-3 text-sm', fieldClass)}
                />
                <div className="flex justify-end gap-2">
                  <SmallButton onClick={() => close(null)}>Cancel</SmallButton>
                  <SmallButton type="submit" variant="primary">{pending.confirmText ?? 'Save'}</SmallButton>
                </div>
              </form>
            ) : pending.kind === 'choice' ? (
              <div className="flex flex-col gap-2">
                {pending.choices.map((choice) => (
                  <SmallButton key={choice.value} className="justify-start" onClick={() => close(choice.value)}>
                    {choice.label}
                  </SmallButton>
                ))}
                <SmallButton variant="ghost" onClick={() => close(null)}>Cancel</SmallButton>
              </div>
            ) : (
              <div className="flex justify-end gap-2">
                <SmallButton onClick={() => close(false)}>Cancel</SmallButton>
                <SmallButton
                  autoFocus
                  variant={pending.type === 'warning' || pending.type === 'error' ? 'danger' : 'primary'}
                  onClick={() => close(true)}
                >
                  {pending.confirmText ?? 'OK'}
                </SmallButton>
              </div>
            )}
          </div>
        ) : null}
      </Modal>
    </DialogContext.Provider>
  )
}

export function useDialogs(): DialogApi {
  const ctx = React.useContext(DialogContext)
  if (!ctx) throw new Error('useDialogs must be used inside <DialogProvider>')
  return ctx
}
