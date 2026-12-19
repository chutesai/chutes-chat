import React from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import { Wordmark } from './brand'
import { ThemeToggle } from './theme-toggle'

/**
 * Building blocks in the Chutes brand style (chutes.ai / vms.chutes.ai):
 * square corners, 1px hairlines, solid ink primary buttons, outlined
 * secondary buttons, mono uppercase labels. Colours come from the theme
 * tokens (styles/globals.css), never raw values.
 */

/** Text fields: hairline box on paper, the focus colour on focus. */
export const fieldClass =
  'border border-boundary bg-bg text-fg outline-hidden placeholder:text-muted focus:border-focus focus:ring-1 focus:ring-focus disabled:opacity-60'

/**
 * Square radio in the brand style (no native circle): a hairline box that
 * fills with ink, leaving a paper inset, when checked.
 */
export const radioClass =
  'mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer appearance-none border border-boundary bg-bg transition-colors checked:border-fg checked:bg-fg checked:shadow-[inset_0_0_0_3px_rgb(var(--rgb-bg))] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-60'

/**
 * A native <select> with the brand chevron instead of the browser's arrow.
 * The chevron is an inline SVG icon (a CSS data: URL would be blocked by
 * the CSP's img-src). `block` makes it fill its container.
 */
export function Select({ className, block = false, ...props }: React.SelectHTMLAttributes<HTMLSelectElement> & { block?: boolean }) {
  return (
    <span className={cn('relative', block ? 'flex w-full' : 'inline-flex max-w-full')}>
      <select {...props} className={cn('w-full min-w-0 cursor-pointer appearance-none pr-7', fieldClass, className)} />
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
    </span>
  )
}

/** Popover menus (row and header "…" menus). */
export const menuPanelClass = 'border border-border bg-elevated py-1 shadow-[0_14px_32px_-22px_rgb(0_0_0/0.55)]'
export const menuItemClass = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-surface disabled:opacity-40'

/**
 * A centred auth card (sign-in, PIN setup, unlock), modelled on
 * vms.chutes.ai's sign-in card: the wordmark, a mono label, the title.
 */
export function Card({ title, subtitle, eyebrow = 'Chutes Chat', children }: {
  title: string
  subtitle?: React.ReactNode
  /** The small mono label above the title. */
  eyebrow?: string
  children: React.ReactNode
}) {
  return (
    <main className="relative flex min-h-screen items-center justify-center px-4 py-16">
      <div className="absolute right-4 top-4 sm:right-6 sm:top-6">
        <ThemeToggle />
      </div>
      <section className="w-full max-w-[460px] border border-border bg-elevated px-6 py-8 sm:px-8 sm:py-9">
        <Wordmark className="text-[22px]" />
        <p className="mono-meta mt-7">{eyebrow}</p>
        <h1 className="mt-2 text-[26px] font-medium leading-tight tracking-[-0.02em] text-fg">{title}</h1>
        {subtitle ? <p className="mt-3 text-sm leading-relaxed text-reading">{subtitle}</p> : null}
        <div className="mt-6 space-y-4">{children}</div>
      </section>
    </main>
  )
}

export function Button({
  variant = 'primary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'link' | 'danger-link' }) {
  const styles = {
    primary: 'inline-flex h-11 w-full items-center justify-center gap-2 bg-action px-4 text-sm font-medium text-action-fg transition-colors hover:bg-action-hover',
    secondary: 'inline-flex h-11 w-full items-center justify-center gap-2 border border-boundary px-4 text-sm text-fg transition-colors hover:border-fg hover:bg-surface',
    link: 'text-sm text-muted underline decoration-border underline-offset-4 hover:text-fg hover:decoration-fg',
    'danger-link': 'text-sm text-danger underline decoration-danger/40 underline-offset-4 hover:decoration-danger',
  }[variant]
  return (
    <button
      type="button"
      className={`${styles} disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      {...props}
    />
  )
}

export function TextInput({ label, id, ...props }: React.InputHTMLAttributes<HTMLInputElement> & {
  label: string
  id: string
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[13px] text-reading">{label}</label>
      <input
        id={id}
        className={`h-11 w-full px-3 text-sm ${fieldClass}`}
        {...props}
      />
    </div>
  )
}

export function ErrorText({ children }: { children: React.ReactNode }) {
  if (!children) return null
  return <p role="alert" className="border-l-2 border-danger bg-danger-surface px-3 py-2 text-sm text-danger">{children}</p>
}

export function Notice({ children }: { children: React.ReactNode }) {
  if (!children) return null
  return <p role="status" className="border border-border bg-surface px-3 py-2 text-sm text-reading">{children}</p>
}

export function FullPageMessage({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4 text-sm text-muted">
      {children}
    </main>
  )
}

// ---------------------------------------------------------------------------
// Chat UI primitives
// ---------------------------------------------------------------------------

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ')
}

/** A compact icon-only button; `label` is the accessible name and tooltip. */
export function IconButton({
  label,
  className = '',
  active = false,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        'inline-flex h-8 w-8 items-center justify-center text-muted transition-colors hover:bg-surface hover:text-fg',
        'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent',
        active && 'bg-surface text-fg',
        className,
      )}
      {...props}
    />
  )
}

/** Small text button for toolbars and dialogs. */
export function SmallButton({
  variant = 'secondary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }) {
  const styles = {
    primary: 'border border-action bg-action text-action-fg hover:border-action-hover hover:bg-action-hover',
    secondary: 'border border-boundary text-fg hover:border-fg hover:bg-surface',
    danger: 'border border-danger bg-danger text-bg hover:opacity-90',
    ghost: 'border border-transparent text-muted hover:bg-surface hover:text-fg',
  }[variant]
  return (
    <button
      type="button"
      className={cn(
        'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm font-medium transition-colors',
        'disabled:cursor-not-allowed disabled:opacity-50',
        styles,
        className,
      )}
      {...props}
    />
  )
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      role="progressbar"
      aria-label="Loading"
      className={cn('inline-block h-4 w-4 animate-spin rounded-full border-2 border-muted/30 border-t-fg', className)}
    />
  )
}

/** An accessible on/off switch with a label and optional description. */
export function Switch({ id, label, description, checked, onChange, disabled }: {
  id: string
  label: string
  description?: React.ReactNode
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm text-fg">{label}</label>
        {description ? <p className="mt-0.5 text-xs text-muted">{description}</p> : null}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center border transition-colors disabled:opacity-50',
          checked ? 'border-action bg-action' : 'border-boundary bg-transparent',
        )}
      >
        <span className={cn('inline-block h-3.5 w-3.5 transition-transform', checked ? 'translate-x-[18px] bg-action-fg' : 'translate-x-0.5 bg-boundary')} />
      </button>
    </div>
  )
}

/**
 * A modal dialog rendered in a portal: Escape and backdrop click close it,
 * focus moves into it on open and back on close.
 */
export function Modal({
  isOpen,
  onClose,
  title,
  labelledBy,
  children,
  className = '',
  testId,
}: {
  isOpen: boolean
  onClose: () => void
  /** Rendered as the dialog heading (and its accessible name). */
  title?: React.ReactNode
  /** Use instead of `title` when the content renders its own heading. */
  labelledBy?: string
  children: React.ReactNode
  className?: string
  testId?: string
}) {
  const panelRef = React.useRef<HTMLDivElement>(null)
  const headingId = React.useId()

  React.useEffect(() => {
    if (!isOpen) return
    const previous = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    panelRef.current?.focus()
    return () => {
      document.removeEventListener('keydown', onKey)
      previous?.focus?.()
    }
  }, [isOpen, onClose])

  if (!isOpen || typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" data-testid={testId}>
      <div className="absolute inset-0 bg-scrim" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy ?? (title ? headingId : undefined)}
        tabIndex={-1}
        className={cn(
          'relative max-h-[90dvh] w-full max-w-lg overflow-y-auto border border-border bg-elevated text-fg focus:outline-hidden',
          className,
        )}
      >
        {title ? (
          <h2 id={headingId} className="border-b border-border px-5 py-3.5 text-base font-semibold tracking-[-0.01em]">{title}</h2>
        ) : null}
        {children}
      </div>
    </div>,
    document.body,
  )
}
