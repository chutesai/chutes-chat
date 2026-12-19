import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { ComposerModeSwitch, ImageModelPicker, imageModeBlockReason, ToolToggles } from './composer-toolbar'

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
