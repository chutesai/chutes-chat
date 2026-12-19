import * as React from 'react'
import { createPortal } from 'react-dom'
import { Brain, ChevronDown, Lock, Search, Star, X } from 'lucide-react'
import type { ModelInfo } from '@/lib/types'
import { getUtilizationClass, useModelUtilization } from '@/lib/hooks/useModelUtilization'
import { useChutesBalanceStore } from '@/lib/stores/chutesBalanceStore'
import { LOW_BALANCE_USD, compactPrice, formatBalance, formatUsd, priceLine } from '@/lib/chutes-pricing'
import { cn, fieldClass } from '@/components/ui'
import { safeTopUpUrl } from '@/lib/safe-urls'
import { auth } from '@/lib/auth'
import { e2eChuteFor } from '@/lib/e2e/models'

/**
 * Model picker. Every model is billed to the user's Chutes balance, so each
 * row shows its price per 1M tokens and the dropdown header shows the live
 * balance. Favorites are saved by the caller (`onFavoriteToggle`); this
 * component calls no API besides the shared balance/utilization stores.
 */

export interface ModelSelectProps {
  value: string
  onChange: (value: string) => void
  models: ModelInfo[]
  favoriteModels: string[]
  onFavoriteToggle: (modelId: string, isFavorite: boolean) => void
  placeholder?: string
  className?: string
  disabled?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  id?: string
  'aria-label'?: string
}

/** "Billed to your Chutes balance: $0.85 in / $2.65 out per 1M tokens" */
export function modelPriceTitle(model: Pick<ModelInfo, 'id' | 'pricing'>): string {
  const line = priceLine(model)
  return line ? `Billed to your Chutes balance: ${line}` : 'Billed to your Chutes balance'
}

/**
 * The number columns, sized by the popover (a container): narrower on a phone, and Context only where the row still
 * fits beside the headings (a popover of 21rem: screens from about 370 px). The headings use the same classes.
 */
const PRICE_COLUMN = 'w-14 text-right @min-[30rem]:w-[4.25rem]'
const CONTEXT_COLUMN = 'hidden w-14 text-right @min-[21rem]:block @min-[30rem]:w-16'

/** `org/name` → the org (before the last slash, null without one) and the model's own name. */
export function splitModelId(id: string): { org: string | null; name: string } {
  const slash = id.lastIndexOf('/')
  return slash > 0 && slash < id.length - 1 ? { org: id.slice(0, slash), name: id.slice(slash + 1) } : { org: null, name: id }
}

/** "128k ctx" / "1M ctx" */
export function formatContextLength(tokens: number | null | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M ctx`
  }
  return `${Math.round(tokens / 1000)}k ctx`
}

export const ModelSelect = React.memo(function ModelSelect({
  value,
  onChange,
  models,
  favoriteModels = [],
  onFavoriteToggle,
  placeholder = 'Select a model…',
  className,
  disabled,
  searchable = true,
  searchPlaceholder = 'Search models…',
  id,
  'aria-label': ariaLabel,
}: ModelSelectProps) {
  const [isOpen, setIsOpen] = React.useState(false)
  const [highlightedIndex, setHighlightedIndex] = React.useState(-1)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [dropdownPos, setDropdownPos] = React.useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null)
  const utilization = useModelUtilization()
  const containerRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const dropdownRef = React.useRef<HTMLDivElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const listboxId = React.useId()
  // Only arrow-key navigation scrolls the highlighted row into view; hover
  // updates the highlight without moving the list under the cursor.
  const isKeyboardNavRef = React.useRef(false)

  const balance = useChutesBalanceStore((s) => s.balance)
  // E2E inference on: TEE models carry a lock, the others say they are not TEE.
  const e2eOn = auth.getUser()?.e2e_inference === true
  const refreshBalance = useChutesBalanceStore((s) => s.refresh)

  const favoriteSet = React.useMemo(() => new Set(favoriteModels), [favoriteModels])
  const selectedModel = models.find((m) => m.id === value)

  // Favorites first, then by the name each row shows (then its org): the list reads in order.
  const sortedModels = React.useMemo(() => {
    const parts = new Map(models.map((m) => [m.id, splitModelId(m.id)]))
    const text = { sensitivity: 'base', numeric: true } as const
    return [...models].sort((a, b) => {
      const aFav = favoriteSet.has(a.id)
      const bFav = favoriteSet.has(b.id)
      if (aFav !== bFav) return aFav ? -1 : 1
      const pa = parts.get(a.id)!
      const pb = parts.get(b.id)!
      return pa.name.localeCompare(pb.name, undefined, text) || (pa.org ?? '').localeCompare(pb.org ?? '', undefined, text) || a.id.localeCompare(b.id)
    })
  }, [models, favoriteSet])

  const filteredModels = React.useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return sortedModels
    return sortedModels.filter((m) => m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query))
  }, [sortedModels, searchQuery])

  // Position the portal dropdown; flip above the trigger when there's no room below.
  React.useEffect(() => {
    if (!isOpen || !triggerRef.current) {
      setDropdownPos(null)
      return
    }
    const update = () => {
      if (!triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()
      const gap = 6
      const spaceBelow = window.innerHeight - rect.bottom - gap
      const spaceAbove = rect.top - gap
      const preferredHeight = 460
      // Wide enough for whole model names beside the number columns; never wider than the screen less 1rem a side.
      const width = Math.min(window.innerWidth - 32, Math.max(rect.width, 760))
      const left = Math.max(16, Math.min(rect.left, window.innerWidth - width - 16))
      if (spaceBelow >= Math.min(preferredHeight, 220)) {
        setDropdownPos({ top: rect.bottom + gap, left, width, maxHeight: Math.min(spaceBelow - 12, preferredHeight) })
      } else {
        setDropdownPos({ bottom: window.innerHeight - rect.top + gap, left, width, maxHeight: Math.min(spaceAbove - 12, preferredHeight) })
      }
    }
    update()
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [isOpen])

  React.useEffect(() => {
    if (isOpen) {
      void refreshBalance()
      if (searchable) searchInputRef.current?.focus()
    } else {
      setSearchQuery('')
      setHighlightedIndex(-1)
    }
  }, [isOpen, searchable, refreshBalance])

  React.useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (!containerRef.current?.contains(target) && !dropdownRef.current?.contains(target)) setIsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  const choose = (modelId: string) => {
    onChange(modelId)
    setIsOpen(false)
    triggerRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return
    switch (e.key) {
      case 'Enter':
        e.preventDefault()
        if (isOpen && highlightedIndex >= 0 && filteredModels[highlightedIndex]) choose(filteredModels[highlightedIndex].id)
        else if (!isOpen) setIsOpen(true)
        break
      case ' ':
        if (searchable && isOpen) return
        e.preventDefault()
        if (isOpen && highlightedIndex >= 0 && filteredModels[highlightedIndex]) choose(filteredModels[highlightedIndex].id)
        else setIsOpen(!isOpen)
        break
      case 'Escape':
        if (isOpen) {
          e.preventDefault()
          e.stopPropagation()
          setIsOpen(false)
        }
        break
      case 'ArrowDown':
        e.preventDefault()
        if (!isOpen) setIsOpen(true)
        else {
          isKeyboardNavRef.current = true
          setHighlightedIndex((prev) => (prev < filteredModels.length - 1 ? prev + 1 : 0))
        }
        break
      case 'ArrowUp':
        e.preventDefault()
        if (isOpen) {
          isKeyboardNavRef.current = true
          setHighlightedIndex((prev) => (prev > 0 ? prev - 1 : filteredModels.length - 1))
        }
        break
    }
  }

  React.useEffect(() => {
    if (!isOpen || highlightedIndex < 0 || !dropdownRef.current || !isKeyboardNavRef.current) return
    const row = dropdownRef.current.querySelector(`[data-index="${highlightedIndex}"]`)
    row?.scrollIntoView?.({ block: 'nearest' })
    isKeyboardNavRef.current = false
  }, [highlightedIndex, isOpen])

  const renderUtilization = (modelId: string) => {
    const util = utilization.get(modelId)
    if (util === undefined) return null
    const pct = Math.round(util * 100)
    return (
      <span className={cn('w-9 shrink-0 text-right font-mono text-[11px] tabular-nums', getUtilizationClass(util))} title={`${pct}% utilization`}>
        {pct}%
      </span>
    )
  }

  const balanceUsd = balance?.connected ? balance.balance_usd : null
  // https on chutes.ai only; the known billing page otherwise.
  const topUpUrl = safeTopUpUrl(balance?.top_up_url)

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={ariaLabel}
        onClick={() => !disabled && setIsOpen(!isOpen)}
        onKeyDown={handleKeyDown}
        className={cn(
          // One line at a fixed height, whatever the name: the header around it never grows. A container, so the price
          // shows only when the button has room for it beside the name.
          '@container flex h-9 w-full items-center justify-between gap-2 whitespace-nowrap border border-border bg-bg px-3 text-sm text-fg transition-colors',
          'hover:border-boundary',
          isOpen && 'border-fg',
          disabled && 'cursor-not-allowed opacity-50',
          className,
        )}
      >
        <span className={cn('flex min-w-0 flex-1 items-center gap-2', !selectedModel && 'text-muted')}>
          {selectedModel && favoriteSet.has(selectedModel.id) ? (
            <Star className="h-3.5 w-3.5 shrink-0 fill-copper text-copper" aria-hidden="true" />
          ) : null}
          {selectedModel || value ? (
            <TriggerModelName id={selectedModel?.id || value} />
          ) : (
            <span className="truncate">{placeholder}</span>
          )}
          {selectedModel?.supports_reasoning ? (
            <span title="Reasoning"><Brain className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" /></span>
          ) : null}
          {selectedModel && compactPrice(selectedModel) ? (
            <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-muted @min-[22rem]:inline" title={modelPriceTitle(selectedModel)}>
              {compactPrice(selectedModel)}
            </span>
          ) : null}
        </span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted transition-transform', isOpen && 'rotate-180')} aria-hidden="true" />
      </button>

      {isOpen && dropdownPos && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          className="@container fixed z-[70] flex flex-col overflow-hidden border border-border bg-elevated text-fg shadow-[0_18px_40px_-24px_rgb(0_0_0/0.55)]"
          style={{ top: dropdownPos.top, bottom: dropdownPos.bottom, left: dropdownPos.left, width: dropdownPos.width, maxHeight: dropdownPos.maxHeight }}
        >
          <div
            className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-3 py-2 text-xs"
            data-testid="model-select-balance"
          >
            <span className="leading-snug text-muted">
              Every reply is billed to your Chutes balance. Prices per 1M tokens (in/out).
            </span>
            <span className="flex shrink-0 items-center gap-3">
              <span className="eyebrow hidden text-muted sm:inline">Balance</span>
              <b
                className={cn(
                  'font-mono font-medium tabular-nums',
                  balanceUsd != null && balanceUsd <= 0 ? 'text-danger'
                    : balanceUsd != null && balanceUsd < LOW_BALANCE_USD ? 'text-warning' : 'text-fg',
                )}
                title="Your Chutes balance"
              >
                {balanceUsd != null ? formatBalance(balanceUsd) : '…'}
              </b>
              <a
                href={topUpUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="font-medium text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
              >
                Add funds ↗
              </a>
            </span>
          </div>

          {searchable ? (
            <div className="relative shrink-0 border-b border-border p-2">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                aria-label="Search models"
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setHighlightedIndex(0)
                }}
                onKeyDown={handleKeyDown}
                placeholder={searchPlaceholder}
                className={cn('h-9 w-full pl-8 pr-8 text-sm', fieldClass)}
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-4 top-1/2 -translate-y-1/2 text-muted hover:text-fg"
                >
                  <X className="h-4 w-4" />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 font-mono text-[10.5px] tracking-[0.02em] text-muted" aria-hidden="true">
            <span className="min-w-0 flex-1 truncate">Model</span>
            <span className="flex shrink-0 items-center gap-2">
              <span className={PRICE_COLUMN}>Input</span>
              <span className={PRICE_COLUMN}>Output</span>
              <span className={CONTEXT_COLUMN}>Context</span>
              <span className="w-9 text-right">Load</span>
              <span className="w-6" />
            </span>
          </div>
          <div id={listboxId} role="listbox" className="min-h-0 flex-1 overflow-y-auto pb-1 scroll-pb-2">
            {filteredModels.length === 0 ? (
              <div className="px-4 py-3 text-center text-sm text-muted">No models found</div>
            ) : (
              filteredModels.map((model, index) => {
                const isSelected = model.id === value
                const isFavorite = favoriteSet.has(model.id)
                const showFavoritesHeader = !searchQuery && isFavorite && index === 0
                const showAllHeader = !searchQuery && !isFavorite && index > 0 && favoriteSet.has(filteredModels[index - 1].id)
                const price = compactPrice(model)
                const ctx = formatContextLength(model.context_length)
                const { org, name } = splitModelId(model.id)
                return (
                  <React.Fragment key={model.id}>
                    {showFavoritesHeader ? (
                      <div className="eyebrow flex items-center gap-1.5 px-3 pb-1 pt-2.5">
                        <Star className="h-3 w-3" aria-hidden="true" /> Favorites
                      </div>
                    ) : null}
                    {showAllHeader ? (
                      <div className="eyebrow mt-1 border-t border-border px-3 pb-1 pt-2.5">All models</div>
                    ) : null}
                    <div
                      data-index={index}
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => choose(model.id)}
                      onMouseEnter={() => setHighlightedIndex(index)}
                      className={cn(
                        // Below `sm` the numbers go on a line under the name rather than squeezing it.
                        'group flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 border-l-2 py-2 pl-2.5 pr-3 text-sm sm:flex-nowrap',
                        index === highlightedIndex && 'bg-surface',
                        isSelected ? 'border-fg font-medium text-fg' : 'border-transparent text-fg',
                      )}
                    >
                      <span className="flex min-w-0 basis-full items-start gap-1.5 sm:basis-0 sm:flex-1">
                        {org ? (
                          <>
                            {/* The whole id for screen readers (once); on screen the model's name, then its org. */}
                            <span className="sr-only" data-testid="model-id">{model.id}</span>
                            <span className="min-w-0" aria-hidden="true" title={model.id}>
                              <span className="block leading-snug [overflow-wrap:anywhere]" data-testid="model-name">{name}</span>
                              <span className="block text-[11px] font-normal leading-snug text-muted [overflow-wrap:anywhere]" data-testid="model-org">{org}</span>
                            </span>
                          </>
                        ) : (
                          <span className="min-w-0 leading-snug [overflow-wrap:anywhere]" data-testid="model-id">{model.id}</span>
                        )}
                        {model.supports_reasoning ? (
                          <span title="Reasoning" className="mt-0.5"><Brain className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" /></span>
                        ) : null}
                        {e2eOn ? (
                          e2eChuteFor(model.id) ? (
                            <span title="TEE · end-to-end encrypted" className="mt-0.5" data-testid="model-e2e">
                              <Lock className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                              <span className="sr-only">End-to-end encrypted</span>
                            </span>
                          ) : model.confidential_compute ? (
                            <span title="TEE model, not supported in this version of Chutes Chat" className="mt-0.5 shrink-0 font-mono text-[10px] uppercase tracking-[0.06em] text-muted" data-testid="model-tee-unsupported">
                              TEE · unavailable
                            </span>
                          ) : (
                            <span title="Not TEE · not end-to-end encrypted" className="mt-0.5 shrink-0 font-mono text-[10px] uppercase tracking-[0.06em] text-muted" data-testid="model-not-tee">
                              Not TEE
                            </span>
                          )
                        ) : null}
                      </span>
                      <span className="ml-auto flex shrink-0 items-center gap-2">
                        <span
                          data-testid="model-price"
                          className="flex shrink-0 gap-2 font-mono text-[11.5px] tabular-nums text-reading"
                          title={modelPriceTitle(model)}
                        >
                          {price && model.pricing ? (
                            <>
                              <span className={PRICE_COLUMN}>{formatUsd(model.pricing.prompt)}</span>
                              <span className="sr-only">/</span>
                              <span className={PRICE_COLUMN}>{formatUsd(model.pricing.completion)}</span>
                              <span className="sr-only"> per 1M</span>
                            </>
                          ) : (
                            <span className="w-[7.5rem] text-right text-muted @min-[30rem]:w-[9rem]">price unknown</span>
                          )}
                        </span>
                        <span className={cn(CONTEXT_COLUMN, 'shrink-0 font-mono text-[11px] tabular-nums text-muted')}>{ctx ?? '—'}</span>
                        {renderUtilization(model.id) ?? <span className="w-9 shrink-0 text-right font-mono text-[11px] text-muted" aria-hidden="true">—</span>}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            e.preventDefault()
                            onFavoriteToggle(model.id, !isFavorite)
                          }}
                          aria-label={isFavorite ? `Remove ${model.id} from favorites` : `Add ${model.id} to favorites`}
                          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                          className={cn(
                            'shrink-0 p-1 transition-opacity',
                            isFavorite ? 'text-copper' : 'text-muted opacity-60 hover:opacity-100 sm:opacity-0 sm:group-hover:opacity-100',
                          )}
                        >
                          <Star className={cn('h-4 w-4', isFavorite && 'fill-copper')} strokeWidth={1.75} />
                        </button>
                      </span>
                    </div>
                  </React.Fragment>
                )
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
})

/**
 * The chosen model in the trigger, on one line: its org (muted) gives way first, then the end of its name; the whole id
 * is the tooltip.
 */
function TriggerModelName({ id }: { id: string }) {
  const { org, name } = splitModelId(id)
  return (
    <span className="flex min-w-0 items-baseline" title={id}>
      {org ? <span className="min-w-0 shrink-[999] truncate text-muted">{org}/</span> : null}
      <span className="min-w-0 truncate">{name}</span>
    </span>
  )
}
