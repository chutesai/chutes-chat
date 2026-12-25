import React from 'react'

const cn = (...classes: string[]) => classes.filter(Boolean).join(' ')

/** The Chutes mark (chutes.ai's inline SVG), drawn in the current text colour. */
export function ChutesMark({ className = '' }: { className?: string }) {
  return (
    <svg
      viewBox="10 17 56 37"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={cn('h-[0.95em] w-auto shrink-0', className)}
    >
      <path d="M12.2 32.3 32.5 20.4Q40.8 15.3 49.3 19.4L64.2 26.1Q65.9 26.8 64.7 28.4C51.1 25.3 43 27.8 36.1 35.2L25.5 48.6Q23.5 51.2 21.7 48.9L11.3 35.3Q10.2 33.6 12.2 32.3Z" />
      <path d="M36.1 43.1C43.3 34.1 52.9 31.8 63.4 35.1Q64.5 35.5 63.3 36.7C53.5 36.8 48.2 43.4 44.5 50.7Q42.9 54.4 39.8 51.7L36 48.5Q33.4 46.5 36.1 43.1Z" />
    </svg>
  )
}

/**
 * "Chutes" + "Chat" in copper (as vms.chutes.ai's "ChutesVMs"). Sized by
 * the parent's font size; the accessible name is "Chutes Chat".
 */
export function Wordmark({ className = '' }: { className?: string }) {
  return (
    <span
      className={cn('inline-flex select-none items-center gap-[0.32em] font-semibold leading-none tracking-[-0.035em] text-fg', className)}
      role="img"
      aria-label="Chutes Chat"
    >
      <ChutesMark className="h-[0.82em]" />
      <span aria-hidden="true">
        Chutes<span className="font-normal tracking-[-0.02em] text-copper">Chat</span>
      </span>
    </span>
  )
}
