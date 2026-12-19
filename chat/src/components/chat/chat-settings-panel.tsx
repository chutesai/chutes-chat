import React from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Lock, RotateCcw, Trash2, X } from 'lucide-react'
import type { ChatUISettings, ContextTrimStrategy, ModelInfo, SummaryRefreshStrategy, ThemeMode, MessageWidth } from '@/lib/types'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { priceLine } from '@/lib/chutes-pricing'
import { saveChatSystemPrompt } from '@/lib/chat-actions'
import { snapshotModelSettings } from '@/lib/chat-settings'
import { DEFAULT_SAMPLING_VALUES } from '@/lib/hooks/useModelSettings'
import { useChatModelSettings } from '@/lib/hooks/useChatModelSettings'
import { MAX_REQUESTS_PER_MODEL, MAX_SECONDARY_MODELS, MAX_TOTAL_REQUESTS, useMultiModel } from '@/lib/hooks/useMultiModel'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { saveCustomInstructions, savePlainUserSettings, useUserSettingsStore } from '@/lib/stores/userSettingsStore'
import { MAX_SYSTEM_PROMPT_SECTION_CHARS } from '@/lib/system-prompt'
import { SAMPLING_PARAM_KEYS, buildPresetFromParams, describeSamplingParams, type SamplingParamKey } from '@/lib/utils/modelPresets'
import { ModelSelect } from '@/components/ui/model-select'
import { DeleteAccountButton } from '@/components/delete-account'
import { useDialogs } from '@/components/dialogs'
import { Select, SmallButton, Switch, cn, fieldClass } from '@/components/ui'
import { SharedLinksList } from '../share/shared-links-list'
import { e2eSessionOn } from './e2e-status'

/**
 * Chat settings drawer: AI (model, sampling, reasoning, rerolls, multi-model
 * compare, context and summaries), Instructions (custom instructions for
 * every chat + this chat's system prompt, both encrypted before they are stored),
 * Appearance, and Shared links (every live share link, with revoke).
 *
 * AI changes save to the open chat (500ms debounce); with no chat open they
 * stay in preferences and the next new chat inherits them.
 */

export type SettingsTab = 'ai' | 'instructions' | 'appearance' | 'sharing'

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'ai', label: 'AI' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'sharing', label: 'Shared links' },
]

const isTab = (value: string): value is SettingsTab => TABS.some((tab) => tab.id === value)

export function ChatSettingsPanel({ open, onClose, creds, initialTab }: {
  open: boolean
  onClose: () => void
  creds: EncryptionCredentials | null
  initialTab?: SettingsTab
}) {
  const lastTab = usePreferencesStore((s) => s.settingsLastTab)
  const [tab, setTab] = React.useState<SettingsTab>(initialTab ?? (isTab(lastTab) ? lastTab : 'ai'))
  const panelRef = React.useRef<HTMLDivElement>(null)
  const headingId = React.useId()

  React.useEffect(() => {
    if (open && initialTab) setTab(initialTab)
  }, [open, initialTab])

  React.useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', onKey)
    panelRef.current?.focus()
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const chooseTab = (next: SettingsTab) => {
    setTab(next)
    usePreferencesStore.getState().set({ settingsLastTab: next })
  }

  if (!open || typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-40 flex justify-end" data-testid="chat-settings-panel">
      <div className="absolute inset-0 bg-scrim" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        className="relative flex h-full w-full max-w-md flex-col border-l border-border bg-bg text-fg focus:outline-hidden"
      >
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-5">
          <div>
            <p className="mono-meta leading-none">Chutes Chat</p>
            <h2 id={headingId} className="mt-1 text-lg font-medium leading-none tracking-[-0.02em]">Settings</h2>
          </div>
          <button type="button" aria-label="Close settings" onClick={onClose} className="inline-flex h-8 w-8 items-center justify-center border border-border text-muted hover:border-boundary hover:text-fg">
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
        <div role="tablist" aria-label="Settings sections" className="flex gap-5 border-b border-border px-5">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`settings-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`settings-panel-${t.id}`}
              onClick={() => chooseTab(t.id)}
              className={cn(
                '-mb-px border-b-2 py-2.5 text-sm transition-colors',
                tab === t.id ? 'border-fg font-medium text-fg' : 'border-transparent text-muted hover:text-fg',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id={`settings-panel-${tab}`}
          aria-labelledby={`settings-tab-${tab}`}
          className="min-h-0 flex-1 overflow-y-auto px-5 py-5"
        >
          {tab === 'ai' ? <AiTab />
            : tab === 'instructions' ? <InstructionsTab creds={creds} />
              : tab === 'sharing' ? <SharingTab creds={creds} />
                : <AppearanceTab />}
        </div>
        <div className="shrink-0 border-t border-border px-5 py-3" data-testid="settings-account">
          <DeleteAccountButton />
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function Section({ title, description, children }: { title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mb-7">
      <h3 className="eyebrow">{title}</h3>
      {description ? <p className="mt-1 text-xs leading-relaxed text-muted">{description}</p> : null}
      <div className="mt-3 space-y-2">{children}</div>
    </section>
  )
}

function FieldLabel({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return <label htmlFor={htmlFor} className="block text-xs text-reading">{children}</label>
}

const inputClass = `w-full px-2.5 py-1.5 text-sm ${fieldClass}`

/** A number field that commits on blur/Enter; blank commits null. */
function NumberField({ id, label, value, onCommit, min, max, step, placeholder, allowEmpty = true, hint }: {
  id: string
  label: string
  value: number | null | undefined
  onCommit: (value: number | null) => void
  min?: number
  max?: number
  step?: number
  placeholder?: string
  allowEmpty?: boolean
  hint?: React.ReactNode
}) {
  const [draft, setDraft] = React.useState(value == null ? '' : String(value))
  React.useEffect(() => {
    setDraft(value == null ? '' : String(value))
  }, [value])
  const commit = () => {
    const trimmed = draft.trim()
    if (!trimmed) {
      if (allowEmpty) {
        if (value != null) onCommit(null)
      } else {
        setDraft(value == null ? '' : String(value))
      }
      return
    }
    let parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      setDraft(value == null ? '' : String(value))
      return
    }
    if (min !== undefined) parsed = Math.max(min, parsed)
    if (max !== undefined) parsed = Math.min(max, parsed)
    setDraft(String(parsed))
    if (parsed !== value) onCommit(parsed)
  }
  return (
    <div>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        value={draft}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          }
        }}
        className={cn(inputClass, 'mt-1')}
      />
      {hint ? <p className="mt-0.5 text-[11px] text-muted">{hint}</p> : null}
    </div>
  )
}

function SelectField<T extends string>({ id, label, value, options, onChange }: {
  id: string
  label: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
}) {
  return (
    <div>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className="mt-1">
        <Select block id={id} value={value} onChange={(e) => onChange(e.target.value as T)} className={inputClass}>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </div>
    </div>
  )
}

function SegmentedField<T extends string>({ label, value, options, onChange, name }: {
  label: string
  name: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
}) {
  return (
    <fieldset>
      <legend className="text-xs text-reading">{label}</legend>
      <div className="mt-1.5 inline-flex border border-boundary" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <label
            key={o.value}
            className={cn(
              'cursor-pointer px-3.5 py-1.5 text-sm transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-offset-[-2px] focus-within:outline-focus',
              value === o.value ? 'bg-action text-action-fg' : 'text-muted hover:bg-surface hover:text-fg',
            )}
          >
            <input
              type="radio"
              name={name}
              value={o.value}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
              className="sr-only"
            />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

// ---------------------------------------------------------------------------
// AI tab
// ---------------------------------------------------------------------------

interface SamplingSpec {
  label: string
  min: number
  max: number
  step: number
  defaultValue: number
}

const SAMPLING_SPECS: Record<SamplingParamKey, SamplingSpec> = {
  temperature: { label: 'Temperature', min: 0, max: 2, step: 0.05, defaultValue: DEFAULT_SAMPLING_VALUES.temperature },
  max_tokens: { label: 'Max response tokens', min: 1, max: 262_144, step: 1, defaultValue: DEFAULT_SAMPLING_VALUES.max_tokens },
  top_p: { label: 'Top P', min: 0, max: 1, step: 0.01, defaultValue: DEFAULT_SAMPLING_VALUES.top_p },
  top_k: { label: 'Top K', min: -1, max: 250, step: 1, defaultValue: DEFAULT_SAMPLING_VALUES.top_k },
  min_p: { label: 'Min P', min: 0, max: 1, step: 0.01, defaultValue: 0 },
  repetition_penalty: { label: 'Repetition penalty', min: 0.5, max: 2, step: 0.01, defaultValue: DEFAULT_SAMPLING_VALUES.repetition_penalty },
  frequency_penalty: { label: 'Frequency penalty', min: -2, max: 2, step: 0.05, defaultValue: DEFAULT_SAMPLING_VALUES.frequency_penalty },
  presence_penalty: { label: 'Presence penalty', min: -2, max: 2, step: 0.05, defaultValue: DEFAULT_SAMPLING_VALUES.presence_penalty },
}

/** Sampling keys this model exposes (max_tokens always); all of them when the catalog doesn't say. */
export function supportedSamplingKeys(model: ModelInfo | undefined): SamplingParamKey[] {
  const supported = model?.supported_sampling_parameters
  if (!supported || supported.length === 0) return [...SAMPLING_PARAM_KEYS]
  return SAMPLING_PARAM_KEYS.filter((key) => key === 'max_tokens' || supported.includes(key))
}

function AiTab() {
  const { showAlert } = useDialogs()
  const hook = useChatModelSettings(showAlert)
  const prefs = usePreferencesStore()
  const currentChat = useMessageGraphStore((s) => s.currentChat)
  const favoriteModels = useUserSettingsStore((s) => s.favoriteModels)
  const modelPresets = useUserSettingsStore((s) => s.modelPresets)
  const [savingDefaults, setSavingDefaults] = React.useState(false)

  const models = prefs.availableModels
  const model = models.find((m) => m.id === prefs.selectedModel)
  const params = hook.getCurrentModelParams() as Record<string, number | undefined>
  const adjusted = hook.getCurrentModelAdjustedParams()
  const shownKeys = supportedSamplingKeys(model)
  const preset = modelPresets[prefs.selectedModel]

  // For settings without a dedicated hook helper: set the store, then save
  // a fresh snapshot (no stale closures).
  const setAndSave = (updates: Parameters<typeof prefs.set>[0]) => {
    usePreferencesStore.getState().set(updates)
    hook.saveModelSettingsToChat(snapshotModelSettings())
  }

  const multiModel = useMultiModel({
    selectedModel: prefs.selectedModel,
    externalState: {
      multiModelEnabled: prefs.multiModelEnabled,
      setMultiModelEnabled: (v) => setAndSave({ multiModelEnabled: v }),
      primaryModelRequests: prefs.primaryModelRequests,
      setPrimaryModelRequests: (v) => setAndSave({ primaryModelRequests: v }),
      multiModelConfig: prefs.multiModelConfig,
      setMultiModelConfig: (v) => setAndSave({ multiModelConfig: v }),
    },
  })

  const toggleFavorite = (modelId: string, isFavorite: boolean) => {
    const next = isFavorite
      ? Array.from(new Set([...favoriteModels, modelId]))
      : favoriteModels.filter((id) => id !== modelId)
    savePlainUserSettings({ favorite_models: next }).catch((err) => {
      showAlert(err instanceof Error ? err.message : 'Failed to save your favorites.', { type: 'error' })
    })
  }

  const switchModel = (target: string) => {
    if (target === prefs.selectedModel) return
    const inherited = hook.inheritModelParams(target)
    hook.setSelectedModel(target)
    hook.saveModelSettingsToChat(hook.buildCurrentModelSettings(target, inherited))
  }

  const savePreset = async (remove: boolean) => {
    const next = { ...modelPresets }
    if (remove) delete next[prefs.selectedModel]
    else next[prefs.selectedModel] = buildPresetFromParams(params, adjusted, model?.supported_sampling_parameters ?? [...SAMPLING_PARAM_KEYS])
    try {
      await savePlainUserSettings({ model_presets: next })
      showAlert(remove ? 'Preset removed.' : `Saved as the preset for ${prefs.selectedModel}.`, { type: 'info' })
    } catch (err) {
      showAlert(err instanceof Error ? err.message : 'Failed to save the preset.', { type: 'error' })
    }
  }

  const applyPreset = () => {
    if (!preset) return
    hook.replaceModelParams(prefs.selectedModel, preset as Record<string, number>)
    hook.saveModelSettingsToChat(hook.buildCurrentModelSettings(prefs.selectedModel, preset as Record<string, number>))
  }

  const saveDefaults = async () => {
    setSavingDefaults(true)
    try {
      await savePlainUserSettings({ default_model_settings: snapshotModelSettings() })
      showAlert('New chats will start with these settings.', { type: 'info' })
    } catch (err) {
      showAlert(err instanceof Error ? err.message : 'Failed to save your defaults.', { type: 'error' })
    } finally {
      setSavingDefaults(false)
    }
  }

  const otherModels = models.filter((m) => m.id !== prefs.selectedModel && !prefs.multiModelConfig.some((c) => c.modelId === m.id))
  const totalRequests = multiModel.getTotalRequests()
  const strategy = prefs.contextTrimStrategy

  return (
    <div>
      {!currentChat ? (
        <p className="mb-5 border border-border bg-surface px-3 py-2 text-xs leading-relaxed text-reading">
          No chat is open: these settings apply to the next chat you start.
        </p>
      ) : null}

      <Section title="Model" description="Every reply is billed to your Chutes balance.">
        <ModelSelect
          id="settings-model"
          aria-label="Model"
          value={prefs.selectedModel}
          onChange={switchModel}
          models={models}
          favoriteModels={favoriteModels}
          onFavoriteToggle={toggleFavorite}
        />
        {model && priceLine(model) ? (
          <p className="font-mono text-[11px] text-muted" data-testid="settings-model-price">{priceLine(model)}</p>
        ) : null}
      </Section>

      <Section title="Sampling" description="Only adjusted values are sent; the rest use the model's defaults.">
        {shownKeys.map((key) => {
          const spec = SAMPLING_SPECS[key]
          const isAdjusted = adjusted.has(key)
          const value = typeof params[key] === 'number' ? params[key] as number : spec.defaultValue
          const id = `sampling-${key}`
          const max = key === 'max_tokens' && model?.max_output_length ? model.max_output_length : spec.max
          return (
            <div key={key} className="border border-border bg-elevated px-3 py-2" data-testid={`sampling-${key}`}>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={id} className="text-sm">{spec.label}</label>
                <div className="flex items-center gap-1">
                  <span className={cn('font-mono text-[11.5px] tabular-nums', isAdjusted ? 'text-copper' : 'text-muted')}>
                    {isAdjusted ? value : `default (${spec.defaultValue})`}
                  </span>
                  {isAdjusted ? (
                    <button
                      type="button"
                      aria-label={`Reset ${spec.label}`}
                      title="Reset to default"
                      onClick={() => hook.resetModelParam(key)}
                      className="p-1 text-muted hover:bg-surface hover:text-fg"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
              {key === 'max_tokens' ? (
                <NumberField
                  id={id}
                  label="Tokens"
                  value={isAdjusted ? value : null}
                  min={1}
                  max={max}
                  step={1}
                  placeholder={String(spec.defaultValue)}
                  onCommit={(v) => (v === null ? hook.resetModelParam(key) : hook.updateModelParam(key, Math.round(v)))}
                />
              ) : (
                <input
                  id={id}
                  type="range"
                  min={spec.min}
                  max={spec.max}
                  step={spec.step}
                  value={value}
                  onChange={(e) => hook.updateModelParam(key, Number(e.target.value))}
                  className="mt-1 w-full accent-[rgb(var(--rgb-fg))]"
                />
              )}
            </div>
          )
        })}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <SmallButton onClick={() => void savePreset(false)}>Save as preset for this model</SmallButton>
          {preset ? (
            <>
              <SmallButton variant="ghost" onClick={applyPreset}>Apply preset</SmallButton>
              <SmallButton variant="ghost" onClick={() => void savePreset(true)}>Remove preset</SmallButton>
            </>
          ) : null}
        </div>
        {preset ? <p className="text-xs text-muted" data-testid="model-preset-summary">Preset: {describeSamplingParams(preset)}</p> : null}
      </Section>

      <Section title="Reasoning and rerolls">
        {model?.supports_reasoning ? (
          <Switch
            id="settings-reasoning"
            label="Reasoning"
            description="Let the model think before answering (shown as a collapsible panel)."
            checked={prefs.reasoningEnabled}
            onChange={(v) => setAndSave({ reasoningEnabled: v })}
          />
        ) : null}
        <Switch
          id="settings-strip-reasoning"
          label="Strip reasoning from history"
          description="Don't send earlier replies' reasoning back to the model (saves tokens)."
          checked={prefs.stripReasoningFromHistory}
          onChange={(v) => setAndSave({ stripReasoningFromHistory: v })}
        />
        <Switch
          id="settings-reroll-model"
          label="Regenerate with the selected model"
          description="Off: regenerate a reply with the model that wrote it."
          checked={prefs.usePrimaryModelForRerolls}
          onChange={(v) => setAndSave({ usePrimaryModelForRerolls: v })}
        />
        <Switch
          id="settings-discard-original"
          label="Replace the original when regenerating"
          description="Delete the previous version once a new one is saved, instead of keeping it as a branch."
          checked={prefs.discardOriginalOnReroll}
          onChange={(v) => setAndSave({ discardOriginalOnReroll: v })}
        />
      </Section>

      <Section
        title="Compare models"
        description={`Send each message to up to ${MAX_TOTAL_REQUESTS} models at once and pick the reply you like. Each reply is billed.`}
      >
        <Switch
          id="settings-multi-model"
          label="Compare replies"
          checked={prefs.multiModelEnabled}
          onChange={(v) => multiModel.toggleMultiModel(v)}
        />
        {prefs.multiModelEnabled ? (
          <div className="space-y-2" data-testid="multi-model-settings">
            <NumberField
              id="settings-primary-requests"
              label="Replies from the selected model"
              value={prefs.primaryModelRequests}
              min={1}
              max={MAX_REQUESTS_PER_MODEL}
              allowEmpty={false}
              onCommit={(v) => v !== null && multiModel.updatePrimaryRequests(v)}
            />
            {prefs.multiModelConfig.map((config) => (
              <div key={config.modelId} className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <NumberField
                    id={`settings-mm-${config.modelId}`}
                    label={config.modelId}
                    value={config.requests}
                    min={1}
                    max={MAX_REQUESTS_PER_MODEL}
                    allowEmpty={false}
                    onCommit={(v) => v !== null && multiModel.updateMultiModelRequests(config.modelId, v)}
                  />
                </div>
                <button
                  type="button"
                  aria-label={`Stop comparing ${config.modelId}`}
                  onClick={() => multiModel.removeMultiModel(config.modelId)}
                  className="mb-0.5 p-2 text-muted hover:bg-surface hover:text-fg"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {prefs.multiModelConfig.length < MAX_SECONDARY_MODELS && totalRequests < MAX_TOTAL_REQUESTS ? (
              <ModelSelect
                aria-label="Add a model to compare"
                value=""
                placeholder="Add a model to compare…"
                onChange={(id) => multiModel.addMultiModel(id)}
                models={otherModels}
                favoriteModels={favoriteModels}
                onFavoriteToggle={toggleFavorite}
              />
            ) : null}
            <p className="text-xs text-muted">{totalRequests} of {MAX_TOTAL_REQUESTS} replies per message.</p>
          </div>
        ) : null}
      </Section>

      <Section title="Context" description="What happens when the chat no longer fits the model's context window.">
        <NumberField
          id="settings-context-max"
          label="Max context tokens"
          value={prefs.contextMaxTokens}
          min={1024}
          step={1024}
          placeholder={model?.context_length ? `Model limit (${model.context_length.toLocaleString()})` : 'Model limit'}
          hint="Blank uses the model's full context window."
          onCommit={(v) => hook.updateContextMaxTokens(v === null ? null : Math.round(v))}
        />
        <SelectField<ContextTrimStrategy>
          id="settings-context-strategy"
          label="When the chat is too long"
          value={strategy}
          onChange={(v) => hook.updateContextTrimStrategy(v)}
          options={[
            { value: 'summarize', label: 'Summarize older messages' },
            { value: 'remove_oldest', label: 'Drop the oldest messages' },
            { value: 'none', label: 'Do nothing (the request may fail)' },
          ]}
        />
        {strategy === 'remove_oldest' ? (
          <div className="grid grid-cols-2 gap-2">
            <NumberField
              id="settings-trim-percent"
              label="Drop (% of messages)"
              value={prefs.contextTrimMessageCount === null ? prefs.contextTrimTargetPercent : null}
              min={1}
              max={99}
              placeholder="auto"
              onCommit={(v) => hook.updateContextTrimTargetPercent(v === null ? null : Math.round(v))}
            />
            <NumberField
              id="settings-trim-count"
              label="…or this many messages"
              value={prefs.contextTrimMessageCount}
              min={1}
              placeholder="—"
              onCommit={(v) => hook.updateContextTrimMessageCount(v === null ? null : Math.round(v))}
            />
          </div>
        ) : null}
        {strategy === 'summarize' ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <NumberField
                id="settings-summarize-percent"
                label="Summarize (% of messages)"
                value={prefs.contextSummarizeMessageCount === null ? prefs.contextSummarizePercent : null}
                min={1}
                max={99}
                allowEmpty={false}
                onCommit={(v) => v !== null && hook.updateContextSummarizePercent(Math.round(v))}
              />
              <NumberField
                id="settings-summarize-count"
                label="…or this many messages"
                value={prefs.contextSummarizeMessageCount}
                min={1}
                placeholder="—"
                onCommit={(v) => hook.updateContextSummarizeMessageCount(v === null ? null : Math.round(v))}
              />
            </div>
            <NumberField
              id="settings-summarize-every"
              label="Also summarize every N messages"
              value={prefs.contextSummarizeEveryNMessages}
              min={2}
              placeholder="Only when needed"
              onCommit={(v) => hook.updateContextSummarizeEveryNMessages(v === null ? null : Math.round(v))}
            />
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted">Summary model (billed like any reply)</span>
                {prefs.contextSummaryModel ? (
                  <button type="button" className="text-xs text-muted hover:text-fg" onClick={() => hook.updateContextSummaryModel(null)}>
                    Use the default
                  </button>
                ) : null}
              </div>
              <div className="mt-1">
                <ModelSelect
                  aria-label="Summary model"
                  value={prefs.contextSummaryModel ?? ''}
                  placeholder="Default summary model"
                  onChange={(id) => hook.updateContextSummaryModel(id)}
                  models={models}
                  favoriteModels={favoriteModels}
                  onFavoriteToggle={toggleFavorite}
                />
              </div>
            </div>
            <NumberField
              id="settings-summary-temperature"
              label="Summary temperature"
              value={prefs.contextSummaryTemperature}
              min={0}
              max={2}
              step={0.05}
              placeholder="default"
              onCommit={(v) => hook.updateContextSummaryTemperature(v)}
            />
            <SelectField<SummaryRefreshStrategy>
              id="settings-summary-refresh"
              label="Updating the summary"
              value={prefs.contextSummaryRefreshStrategy}
              onChange={(v) => hook.updateContextSummaryRefreshStrategy(v)}
              options={[
                { value: 'incremental', label: 'Extend it with new messages' },
                { value: 'full', label: 'Rewrite it from scratch' },
              ]}
            />
          </>
        ) : null}
      </Section>

      <div className="border-t border-border pt-4">
        <SmallButton onClick={() => void saveDefaults()} disabled={savingDefaults}>
          {savingDefaults ? 'Saving…' : 'Use these as my defaults for new chats'}
        </SmallButton>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Instructions tab
// ---------------------------------------------------------------------------

type SaveState = { status: 'idle' | 'saving' | 'saved' | 'error'; error?: string }

function SaveStatus({ state }: { state: SaveState }) {
  if (state.status === 'saving') return <span className="text-xs text-muted">Saving…</span>
  if (state.status === 'saved') return <span className="text-xs text-success" role="status">Saved</span>
  if (state.status === 'error') return <span className="text-xs text-danger" role="alert">{state.error || 'Failed to save'}</span>
  return null
}

function PromptEditor({ id, label, description, source, disabled, disabledHint, onSave }: {
  id: string
  label: string
  description: React.ReactNode
  source: string
  disabled?: boolean
  disabledHint?: string
  onSave: (text: string) => Promise<void>
}) {
  const [value, setValue] = React.useState(source)
  const [dirty, setDirty] = React.useState(false)
  const [state, setState] = React.useState<SaveState>({ status: 'idle' })

  // Follow the stored value (it may load or change elsewhere) unless the
  // user has unsaved edits.
  React.useEffect(() => {
    if (!dirty) setValue(source)
  }, [source, dirty])

  const save = async () => {
    setState({ status: 'saving' })
    try {
      await onSave(value)
      setDirty(false)
      setState({ status: 'saved' })
    } catch (err) {
      setState({ status: 'error', error: err instanceof Error ? err.message : 'Failed to save' })
    }
  }

  const over = value.length > MAX_SYSTEM_PROMPT_SECTION_CHARS
  return (
    <div>
      <label htmlFor={id} className="eyebrow">{label}</label>
      <p className="mt-0.5 text-xs text-muted">{description}</p>
      <textarea
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          setValue(e.target.value)
          setDirty(true)
          if (state.status !== 'idle') setState({ status: 'idle' })
        }}
        rows={7}
        maxLength={MAX_SYSTEM_PROMPT_SECTION_CHARS}
        className={cn(inputClass, 'mt-2 resize-y leading-relaxed')}
      />
      {disabled && disabledHint ? <p className="mt-1 text-xs text-muted">{disabledHint}</p> : null}
      <div className="mt-1 flex items-center justify-between gap-2">
        <span className={cn('text-[11px] tabular-nums', over ? 'text-danger' : 'text-muted')}>
          {value.length.toLocaleString()} / {MAX_SYSTEM_PROMPT_SECTION_CHARS.toLocaleString()}
        </span>
        <div className="flex items-center gap-2">
          <SaveStatus state={state} />
          <SmallButton variant="primary" onClick={() => void save()} disabled={disabled || !dirty || over || state.status === 'saving'}>
            Save
          </SmallButton>
        </div>
      </div>
    </div>
  )
}

function InstructionsTab({ creds }: { creds: EncryptionCredentials | null }) {
  const customInstructions = useUserSettingsStore((s) => s.customInstructions)
  const unreadable = useUserSettingsStore((s) => s.customInstructionsUnreadable)
  const currentChat = useMessageGraphStore((s) => s.currentChat)

  const requireCreds = () => {
    if (!creds) throw new Error('Unlock with your PIN first.')
    return creds
  }

  return (
    <div className="space-y-6">
      <p className="flex items-start gap-2 border border-border bg-surface px-3 py-2 text-xs leading-relaxed text-reading">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {e2eSessionOn()
          ? 'Both are encrypted in this browser before they are stored, and sent with each message (end-to-end encrypted on TEE models).'
          : 'Both are encrypted in this browser before they are stored, and sent with each message.'}
      </p>
      {unreadable ? (
        <p role="alert" className="flex items-start gap-2 border-l-2 border-warning bg-warning-surface px-3 py-2 text-xs text-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
          Your saved custom instructions couldn&apos;t be decrypted. Saving here replaces them.
        </p>
      ) : null}
      <PromptEditor
        id="settings-custom-instructions"
        label="Custom instructions"
        description="Applied to every chat: how you'd like the model to respond, and anything it should know about you."
        source={customInstructions}
        onSave={(text) => saveCustomInstructions(text, requireCreds())}
      />
      <PromptEditor
        key={currentChat?.id ?? 'no-chat'}
        id="settings-chat-system-prompt"
        label="This chat's system prompt"
        description="Applied to this chat only, after your custom instructions."
        source={currentChat?.system_prompt ?? ''}
        disabled={!currentChat}
        disabledHint="Open a chat to give it its own system prompt."
        onSave={(text) => {
          if (!currentChat) return Promise.reject(new Error('No chat is open.'))
          return saveChatSystemPrompt(currentChat.id, text, requireCreds())
        }}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Appearance tab
// ---------------------------------------------------------------------------

const FONT_SIZES = [13, 14, 15, 16, 17, 18, 19]

function AppearanceTab() {
  const { showAlert } = useDialogs()
  const ui = usePreferencesStore((s) => s.chatUISettings)

  const update = (patch: Partial<ChatUISettings>) => {
    savePlainUserSettings({ chat_ui_settings: { ...ui, ...patch } }).catch((err) => {
      showAlert(err instanceof Error ? err.message : 'Failed to save your appearance settings.', { type: 'error' })
    })
  }

  return (
    <div className="space-y-5">
      <SegmentedField<ThemeMode>
        label="Theme"
        name="settings-theme"
        value={ui.theme}
        onChange={(theme) => update({ theme })}
        options={[
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
          { value: 'system', label: 'System' },
        ]}
      />
      <SelectField<string>
        id="settings-font-size"
        label="Message text size"
        value={String(ui.font_size)}
        onChange={(v) => update({ font_size: Number(v) })}
        options={FONT_SIZES.map((size) => ({ value: String(size), label: `${size}px` }))}
      />
      <SegmentedField<MessageWidth>
        label="Message width"
        name="settings-width"
        value={ui.message_width}
        onChange={(message_width) => update({ message_width })}
        options={[
          { value: 'normal', label: 'Normal' },
          { value: 'wide', label: 'Wide' },
          { value: 'full', label: 'Full' },
        ]}
      />
      <SegmentedField<'right' | 'left'>
        label="Message actions side"
        name="settings-actions-side"
        value={ui.action_buttons_side}
        onChange={(action_buttons_side) => update({ action_buttons_side })}
        options={[
          { value: 'left', label: 'Left' },
          { value: 'right', label: 'Right' },
        ]}
      />
      <div className="divide-y divide-border">
        <Switch
          id="settings-enter-to-send"
          label="Enter sends"
          description="Off: Ctrl/Cmd+Enter sends and Enter adds a line."
          checked={ui.enter_to_send}
          onChange={(enter_to_send) => update({ enter_to_send })}
        />
        <Switch
          id="settings-auto-scroll"
          label="Follow new replies"
          description="Scroll along while a reply streams in."
          checked={!ui.disable_auto_scroll}
          onChange={(follow) => update({ disable_auto_scroll: !follow })}
        />
        <Switch
          id="settings-hide-trim"
          label="Hide trim notices"
          description="Summary notices still show."
          checked={ui.hide_trim_notices}
          onChange={(hide_trim_notices) => update({ hide_trim_notices })}
        />
        <Switch
          id="settings-expand-reasoning"
          label="Expand reasoning"
          description="Show reasoning panels open by default."
          checked={ui.expand_reasoning}
          onChange={(expand_reasoning) => update({ expand_reasoning })}
        />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared links tab
// ---------------------------------------------------------------------------

function SharingTab({ creds }: { creds: EncryptionCredentials | null }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        Links you shared, across every chat. Anyone with a link can read that snapshot until you revoke it or it
        expires. Deleting a chat revokes its links.
      </p>
      <SharedLinksList creds={creds} showChatTitles emptyText="You haven’t shared any chats." />
    </div>
  )
}
