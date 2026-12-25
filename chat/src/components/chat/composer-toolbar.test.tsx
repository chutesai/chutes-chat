import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { ComposerModeSwitch, ImageModelPicker, imageModeBlockReason, ToolToggles, VideoOptions, videoChoice, videoModeBlockReason } from './composer-toolbar'

afterEach(() => cleanup())

const flux = { id: 'img/flux', name: 'FLUX', kind: 'generate' as const }
const editor = { id: 'img/edit', name: 'Qwen Edit', kind: 'edit' as const }

// A model the chat runs end-to-end encrypted (lib/e2e/models.ts): web search runs only in that tool loop.
const TEE = { id: 'Qwen/Qwen3.6-27B-TEE', supported_features: ['tools'] }

describe('ToolToggles', () => {
  it('turns tools on for a tool-capable model', () => {
    render(<ToolToggles model={TEE} webSearchAvailable />)
    const search = screen.getByRole('button', { name: 'Search' })
    expect(search).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(search)
    expect(usePreferencesStore.getState().webSearchEnabled).toBe(true)
    expect(search).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Image tool' }))
    expect(usePreferencesStore.getState().imageToolEnabled).toBe(true)
  })

  it('is disabled and says why for a model without tools', () => {
    usePreferencesStore.getState().set({ webSearchEnabled: true })
    render(<ToolToggles model={{ id: 'plain', name: 'Plain' }} webSearchAvailable />)
    const search = screen.getByRole('button', { name: 'Search' })
    expect(search).toBeDisabled()
    expect(search).toHaveAttribute('aria-pressed', 'false')
    expect(search.getAttribute('title')).toMatch(/Plain can't use tools \(web search, image generation\)/)
  })

  it('has no search toggle unless the backend offers web search', () => {
    usePreferencesStore.getState().set({ webSearchEnabled: true })
    const { rerender } = render(<ToolToggles model={{ id: 'm', supported_features: ['tools'] }} />)
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Image tool' })).toBeEnabled()
    rerender(<ToolToggles model={{ id: 'plain', name: 'Plain' }} />)
    expect(screen.getByRole('button', { name: 'Image tool' }).getAttribute('title')).toBe("Plain can't use tools (image generation). Pick a model that supports tools.")
    rerender(<ToolToggles model={TEE} webSearchAvailable />)
    expect(screen.getByRole('button', { name: 'Search' })).toBeEnabled()
  })

  it('offers web search only to a model that runs end-to-end encrypted', () => {
    usePreferencesStore.getState().set({ webSearchEnabled: true })
    render(<ToolToggles model={{ id: 'other/model', name: 'Other', supported_features: ['tools'] }} webSearchAvailable />)
    const search = screen.getByRole('button', { name: 'Search' })
    expect(search).toBeDisabled()
    expect(search).toHaveAttribute('aria-pressed', 'false')
    expect(search.getAttribute('title')).toBe("Other isn't end-to-end encrypted, so it can't use web search. Pick a TEE model.")
    expect(screen.getByRole('button', { name: 'Image tool' })).toBeEnabled()
  })
})

describe('image mode controls', () => {
  it('switches the composer mode', () => {
    render(<ComposerModeSwitch />)
    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    expect(usePreferencesStore.getState().composerMode).toBe('image')
    expect(screen.getByRole('button', { name: 'Image' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('lists image models by kind and reports the pick', () => {
    const onChange = vi.fn()
    const both = { id: 'img/flux', name: 'FLUX (edit)', kind: 'edit' as const }
    render(<ImageModelPicker models={[flux, editor, both]} value="generate:img/flux" onChange={onChange} />)
    const select = screen.getByRole('combobox', { name: 'Image model' })
    expect(screen.getByRole('group', { name: 'Generate' })).toBeInTheDocument()
    // One chute can be listed under both kinds: options are keyed by kind.
    expect(screen.getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['generate:img/flux', 'edit:img/edit', 'edit:img/flux'])
    fireEvent.change(select, { target: { value: 'edit:img/flux' } })
    expect(onChange).toHaveBeenCalledWith('edit:img/flux')
  })

  it('explains what blocks an image-mode send (never switching models itself)', () => {
    const base = { modelsLoaded: true, models: [flux, editor], attachments: [] as Array<{ kind: string }> }
    expect(imageModeBlockReason({ ...base, selected: flux })).toBeNull()
    expect(imageModeBlockReason({ ...base, selected: flux, attachments: [{ kind: 'image' }] })).toMatch(/FLUX only creates new images\. Pick an edit model/)
    expect(imageModeBlockReason({ ...base, selected: editor, attachments: [{ kind: 'image' }] })).toBeNull()
    expect(imageModeBlockReason({ ...base, selected: { ...editor, max_input_images: 1 }, attachments: [{ kind: 'image' }, { kind: 'image' }] }))
      .toBe('Qwen Edit edits up to 1 image at a time. Remove 1.')
    expect(imageModeBlockReason({ ...base, selected: editor, attachments: [{ kind: 'pdf' }] })).toMatch(/only takes images/)
    expect(imageModeBlockReason({ ...base, models: [], selected: undefined })).toMatch(/No image models/)
    expect(imageModeBlockReason({ ...base, modelsLoaded: false, selected: undefined })).toBeNull()
  })
})

describe('video mode controls', () => {
  const small = {
    id: 'example/video-model', name: 'Example video', kind: 'video' as const,
    durations: [4, 5, 6], default_duration: 5, resolutions: ['480p', '720p'], default_resolution: '720p',
    aspect_ratios: ['16:9', '9:16'], default_aspect_ratio: '16:9',
  }
  const large = { ...small, id: 'example/video-model-large', name: 'Example video large', resolutions: ['480p', '720p', '1080p'] }

  it('offers Video only when the catalog lists a video model', () => {
    const { rerender } = render(<ComposerModeSwitch />)
    expect(screen.queryByRole('button', { name: 'Video' })).toBeNull()
    rerender(<ComposerModeSwitch videoAvailable />)
    fireEvent.click(screen.getByRole('button', { name: 'Video' }))
    expect(usePreferencesStore.getState().composerMode).toBe('video')
  })

  it('limits the choices to what the model takes', () => {
    usePreferencesStore.getState().set({ selectedVideoModel: small.id, videoResolution: '1080p', videoDuration: null })
    render(<VideoOptions models={[small, large]} />)
    const resolution = screen.getByRole('combobox', { name: 'Resolution' })
    expect([...resolution.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['480p', '720p'])
    // The selected model has no 1080p: its default shows.
    expect(resolution).toHaveValue('720p')
    expect(screen.getByRole('combobox', { name: 'Duration' })).toHaveValue('5')
    expect(videoChoice(small, { videoDuration: 6, videoResolution: '1080p', videoAspectRatio: '9:16' }))
      .toEqual({ duration: 6, resolution: '720p', aspect_ratio: '9:16' })
    expect(videoChoice(large, { videoDuration: null, videoResolution: '1080p', videoAspectRatio: null }).resolution).toBe('1080p')
  })

  it('starts a video from one picture, whose shape it follows, with sound unless turned off', () => {
    const framed = { ...small, aspect_ratios: ['1:1', '16:9', 'adaptive'], default_aspect_ratio: '1:1', sound: true, first_frame: true }
    const none = { videoDuration: null, videoResolution: null, videoAspectRatio: null }
    expect(videoChoice(framed, none)).toEqual({ duration: 5, resolution: '720p', aspect_ratio: '16:9', sound: true })
    expect(videoChoice(framed, { ...none, videoSound: false }, true)).toEqual({ duration: 5, resolution: '720p', aspect_ratio: 'adaptive', sound: false })
    expect(videoChoice(framed, { ...none, videoAspectRatio: '1:1' }, true).aspect_ratio).toBe('1:1')
    expect(videoModeBlockReason(framed, [{ kind: 'image' }])).toBeNull()
    expect(videoModeBlockReason(framed, [{ kind: 'image' }, { kind: 'image' }])).toMatch(/one picture/)
    expect(videoModeBlockReason(framed, [{ kind: 'pdf' }])).toMatch(/a picture only/)
    expect(videoModeBlockReason(small, [{ kind: 'image' }])).toMatch(/text prompt only/)
    usePreferencesStore.getState().set({ selectedVideoModel: framed.id, videoSound: true })
    render(<VideoOptions models={[framed]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sound' }))
    expect(usePreferencesStore.getState().videoSound).toBe(false)
    usePreferencesStore.getState().set({ videoSound: true })
  })

  it('says TEE or Non-TEE for every image and video model, in the list and for the selected one', () => {
    const media = { id: 'example/image-model', name: 'Example image', kind: 'generate' as const, tee: false, media: true }
    render(<ImageModelPicker models={[{ ...flux, tee: true }, { id: 'z-image-turbo', name: 'Z-Image Turbo', kind: 'generate' }, media, editor]} value="generate:example/image-model" onChange={() => {}} />)
    const generate = screen.getByRole('group', { name: 'Generate' })
    // Z-Image Turbo: the server gave no answer, the bundle's own list has it.
    expect([...generate.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['FLUX · TEE', 'Z-Image Turbo · TEE', 'Example image · Non-TEE'])
    expect(screen.getByRole('option', { name: 'Qwen Edit · Non-TEE' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Image model' })).toHaveDisplayValue('Example image · Non-TEE')
    cleanup()
    usePreferencesStore.getState().set({ selectedVideoModel: large.id })
    render(<VideoOptions models={[small, large]} />)
    expect(screen.getByRole('combobox', { name: 'Video model' })).toHaveDisplayValue(/ · Non-TEE$/)
  })
})
