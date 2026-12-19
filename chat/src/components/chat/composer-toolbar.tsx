import React from 'react'
import { Globe, ImagePlus } from 'lucide-react'
import { imageModelKey, type ImageModel } from '@/lib/api'
import { e2eChuteFor } from '@/lib/e2e/models'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import type { ModelInfo } from '@/lib/types'
import { modelSupportsTools } from '@/lib/types'
import { Select, cn } from '../ui'

function ToolToggle({ label, icon: Icon, pressed, disabled, title, onToggle }: {
  label: string
  icon: typeof Globe
  pressed: boolean
  disabled: boolean
  title: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      title={title}
      onClick={onToggle}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 border px-2 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        pressed && !disabled ? 'border-fg bg-surface text-fg' : 'border-transparent text-muted hover:bg-surface hover:text-fg',
      )}
    >
      <Icon className={cn('h-3.5 w-3.5', pressed && !disabled && 'text-copper')} strokeWidth={1.75} /> {label}
    </button>
  )
}

/**
 * The composer's tool toggles: web search (only when the backend offers it
 * and this build pins the search VMs' key and endpoint, `webSearchAvailable`)
 * and image generation, offered to the model only when the catalog says it
 * can call tools; otherwise the toggles are disabled and say why. Web search
 * runs in the browser's end-to-end encrypted tool loop (lib/websearch), so
 * only models that run end-to-end encrypted can use it. The toggles belong to
 * the open chat (preferencesStore `toolsByChat`): a new chat starts with both
 * off.
 */
export function ToolToggles({ model, disabled = false, webSearchAvailable = false }: {
  model: ModelInfo | undefined
  disabled?: boolean
  webSearchAvailable?: boolean
}) {
  const webSearch = usePreferencesStore((s) => s.webSearchEnabled)
  const imageTool = usePreferencesStore((s) => s.imageToolEnabled)
  const supported = modelSupportsTools(model)
  const name = model?.name || model?.id || 'This model'
  const toolNames = webSearchAvailable ? 'web search, image generation' : 'image generation'
  const unsupportedTitle = `${name} can't use tools (${toolNames}). Pick a model that supports tools.`
  const searchRuns = supported && Boolean(e2eChuteFor(model?.id))
  const searchTitle = !supported
    ? unsupportedTitle
    : !searchRuns
      ? `${name} isn't end-to-end encrypted, so it can't use web search. Pick a TEE model.`
      : webSearch ? 'Web search on: the model may search the web' : 'Let the model search the web'
  return (
    <div role="group" aria-label="Tools" className="flex items-center gap-0.5">
      {webSearchAvailable ? (
        <ToolToggle
          label="Search"
          icon={Globe}
          pressed={webSearch && searchRuns}
          disabled={disabled || !searchRuns}
          title={searchTitle}
          onToggle={() => usePreferencesStore.getState().setChatTools({ webSearchEnabled: !webSearch })}
        />
      ) : null}
      <ToolToggle
        label="Image tool"
        icon={ImagePlus}
        pressed={imageTool && supported}
        disabled={disabled || !supported}
        title={supported ? (imageTool ? 'Image generation on: the model may create images' : 'Let the model generate images') : unsupportedTitle}
        onToggle={() => usePreferencesStore.getState().setChatTools({ imageToolEnabled: !imageTool })}
      />
    </div>
  )
}

/** Chat / Image composer mode. */
export function ComposerModeSwitch({ disabled = false }: { disabled?: boolean }) {
  const mode = usePreferencesStore((s) => s.composerMode)
  return (
    <div role="group" aria-label="Composer mode" className="mr-1 flex items-center border border-border">
      {(['chat', 'image'] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          disabled={disabled}
          onClick={() => usePreferencesStore.getState().set({ composerMode: value })}
          className={cn(
            'h-[26px] px-2.5 text-xs transition-colors disabled:opacity-50',
            mode === value ? 'bg-action text-action-fg' : 'text-muted hover:bg-surface hover:text-fg',
          )}
        >
          {value === 'chat' ? 'Chat' : 'Image'}
        </button>
      ))}
    </div>
  )
}

/**
 * The image model for image mode, grouped by what it does. Values are
 * `${kind}:${id}` keys (one chute can be both). Never switched silently.
 */
export function ImageModelPicker({ models, value, onChange, disabled = false }: {
  models: ImageModel[]
  value: string | null
  onChange: (key: string) => void
  disabled?: boolean
}) {
  const generate = models.filter((m) => m.kind === 'generate')
  const edit = models.filter((m) => m.kind === 'edit')
  return (
    <Select
      aria-label="Image model"
      value={value ?? ''}
      disabled={disabled || models.length === 0}
      onChange={(e) => onChange(e.target.value)}
      className="h-7 max-w-[14rem] truncate pl-1.5 text-xs"
    >
      {models.length === 0 ? <option value="">No image models</option> : null}
      {generate.length > 0 ? (
        <optgroup label="Generate">
          {generate.map((m) => <option key={imageModelKey(m)} value={imageModelKey(m)}>{m.name || m.id}</option>)}
        </optgroup>
      ) : null}
      {edit.length > 0 ? (
        <optgroup label="Edit (attach an image)">
          {edit.map((m) => <option key={imageModelKey(m)} value={imageModelKey(m)}>{m.name || m.id}</option>)}
        </optgroup>
      ) : null}
    </Select>
  )
}

/** Why an image-mode draft can't be sent, or null. */
export function imageModeBlockReason(params: {
  modelsLoaded: boolean
  models: ImageModel[]
  selected: ImageModel | undefined
  attachments: ReadonlyArray<{ kind: string }>
}): string | null {
  if (!params.modelsLoaded) return null
  if (params.models.length === 0) return 'No image models are available right now. Switch back to Chat, or try again later.'
  if (!params.selected) return 'Pick an image model.'
  if (params.attachments.some((a) => a.kind !== 'image')) return 'Image mode only takes images. Remove the other files or switch back to Chat.'
  const name = params.selected.name || params.selected.id
  if (params.attachments.length > 0 && params.selected.kind === 'generate') {
    return `${name} only creates new images. Pick an edit model to change the attached image.`
  }
  const max = params.selected.max_input_images
  if (params.selected.kind === 'edit' && max && params.attachments.length > max) {
    return `${name} edits up to ${max} image${max === 1 ? '' : 's'} at a time. Remove ${params.attachments.length - max}.`
  }
  return null
}
