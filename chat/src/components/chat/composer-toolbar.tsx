import React from 'react'
import { Globe, ImagePlus, Volume2, VolumeX } from 'lucide-react'
import { imageModelKey, type ImageModel, type MediaModel } from '@/lib/api'
import { e2eChuteFor, e2eImageModel } from '@/lib/e2e/models'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import type { ModelInfo } from '@/lib/types'
import { modelSupportsTools } from '@/lib/types'
import { Select, cn } from '../ui'
import { nameWithTee } from '../ui/tee-label'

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

const MODE_LABELS = { chat: 'Chat', image: 'Image', video: 'Video' } as const

/** Chat / Image / Video composer mode. Video only when the catalog lists a video model. */
export function ComposerModeSwitch({ disabled = false, videoAvailable = false }: { disabled?: boolean; videoAvailable?: boolean }) {
  const mode = usePreferencesStore((s) => s.composerMode)
  const modes = videoAvailable ? (['chat', 'image', 'video'] as const) : (['chat', 'image'] as const)
  return (
    <div role="group" aria-label="Composer mode" className="mr-1 flex items-center border border-border">
      {modes.map((value) => (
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
          {MODE_LABELS[value]}
        </button>
      ))}
    </div>
  )
}

/** An image model's name with TEE or Non-TEE. Without the server's answer, a model of the bundle's own list is a TEE model. */
export function imageModelLabel(model: ImageModel): string {
  return nameWithTee(model.name || model.id, model.tee ?? e2eImageModel(model.id, model.kind) !== null)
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
      className="h-7 max-w-[17rem] truncate pl-1.5 text-xs"
    >
      {models.length === 0 ? <option value="">No image models</option> : null}
      {generate.length > 0 ? (
        <optgroup label="Generate">
          {generate.map((m) => <option key={imageModelKey(m)} value={imageModelKey(m)}>{imageModelLabel(m)}</option>)}
        </optgroup>
      ) : null}
      {edit.length > 0 ? (
        <optgroup label="Edit (attach an image)">
          {edit.map((m) => <option key={imageModelKey(m)} value={imageModelKey(m)}>{imageModelLabel(m)}</option>)}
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

/**
 * The video choices a model takes: the chosen value when the model takes it, else the model's default. With a picture
 * to start from (`picture`) the default shape is the picture's own.
 */
export function videoChoice(
  model: MediaModel | undefined,
  prefs: { videoDuration: number | null; videoResolution: string | null; videoAspectRatio: string | null; videoSound?: boolean },
  picture = false,
) {
  if (!model) return { duration: undefined, resolution: undefined, aspect_ratio: undefined }
  const pick = <T,>(chosen: T | null, allowed: T[] | null | undefined, fallback: T | null | undefined): T | undefined => {
    if (!allowed || allowed.length === 0) return undefined
    if (chosen !== null && allowed.includes(chosen)) return chosen
    return fallback !== null && fallback !== undefined && allowed.includes(fallback) ? fallback : allowed[0]
  }
  return {
    duration: pick(prefs.videoDuration, model.durations, model.default_duration),
    resolution: pick(prefs.videoResolution, model.resolutions, model.default_resolution),
    aspect_ratio: pick(prefs.videoAspectRatio, model.aspect_ratios, picture ? 'adaptive' : model.aspect_ratios?.includes('16:9') ? '16:9' : model.default_aspect_ratio),
    ...(model.sound ? { sound: prefs.videoSound !== false } : {}),
  }
}

/** Why a video-mode draft can't be sent, or null. */
export function videoModeBlockReason(model: MediaModel | undefined, attachments: ReadonlyArray<{ kind: string }>): string | null {
  if (attachments.length === 0) return null
  const name = model?.name || model?.id || 'This model'
  if (!model?.first_frame) return `${name} takes a text prompt only. Remove the attached files or switch back to Chat.`
  if (attachments.some((a) => a.kind !== 'image')) return 'Video mode takes a picture only. Remove the other files or switch back to Chat.'
  return attachments.length > 1 ? 'A video starts from one picture. Remove the others.' : null
}

/** Video mode's model and its choices, limited to what the model takes. */
export function VideoOptions({ models, disabled = false, picture = false }: { models: MediaModel[]; disabled?: boolean; picture?: boolean }) {
  const selected = usePreferencesStore((s) => s.selectedVideoModel)
  const duration = usePreferencesStore((s) => s.videoDuration)
  const resolution = usePreferencesStore((s) => s.videoResolution)
  const aspectRatio = usePreferencesStore((s) => s.videoAspectRatio)
  const sound = usePreferencesStore((s) => s.videoSound)
  const model = models.find((m) => m.id === selected) ?? models[0]
  const choice = videoChoice(model, { videoDuration: duration, videoResolution: resolution, videoAspectRatio: aspectRatio }, picture)
  const set = usePreferencesStore.getState().set
  const selectClass = 'h-7 truncate pl-1.5 text-xs'
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="video-options">
      <Select
        aria-label="Video model"
        value={model?.id ?? ''}
        disabled={disabled || models.length === 0}
        onChange={(e) => set({ selectedVideoModel: e.target.value })}
        className={cn(selectClass, 'max-w-[17rem]')}
      >
        {models.length === 0 ? <option value="">No video models</option> : null}
        {models.map((m) => <option key={m.id} value={m.id}>{nameWithTee(m.name || m.id, false)}</option>)}
      </Select>
      {model?.durations?.length ? (
        <Select aria-label="Duration" value={String(choice.duration ?? '')} disabled={disabled} onChange={(e) => set({ videoDuration: Number(e.target.value) })} className={cn(selectClass, 'w-[4.5rem]')}>
          {model.durations.map((d) => <option key={d} value={d}>{d} s</option>)}
        </Select>
      ) : null}
      {model?.resolutions?.length ? (
        <Select aria-label="Resolution" value={choice.resolution ?? ''} disabled={disabled} onChange={(e) => set({ videoResolution: e.target.value })} className={cn(selectClass, 'w-[4.75rem]')}>
          {model.resolutions.map((r) => <option key={r} value={r}>{r}</option>)}
        </Select>
      ) : null}
      {model?.aspect_ratios?.length ? (
        <Select aria-label="Aspect ratio" value={choice.aspect_ratio ?? ''} disabled={disabled} onChange={(e) => set({ videoAspectRatio: e.target.value })} className={cn(selectClass, 'w-[5.25rem]')}>
          {model.aspect_ratios.map((r) => <option key={r} value={r}>{r === 'adaptive' ? 'Adaptive' : r}</option>)}
        </Select>
      ) : null}
      {model?.sound ? (
        <ToolToggle
          label="Sound"
          icon={sound ? Volume2 : VolumeX}
          pressed={sound}
          disabled={disabled}
          title={sound ? 'The video gets sound' : 'The video is silent'}
          onToggle={() => set({ videoSound: !sound })}
        />
      ) : null}
    </div>
  )
}
