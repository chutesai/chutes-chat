import { describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('@/lib/hooks/useModelUtilization', () => ({
  useModelUtilization: () => new Map([['Qwen/Qwen3.6-27B-TEE', 0.62]]),
  getUtilizationClass: () => '',
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getChutesBalance: vi.fn(async () => ({ connected: true, balance_usd: 12.4, top_up_url: 'https://chutes.ai/top-up' })),
}))

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import type { ModelInfo } from '@/lib/types'
import { useChutesBalanceStore } from '@/lib/stores/chutesBalanceStore'
import { formatContextLength, ModelSelect, modelPriceTitle, splitModelId } from './model-select'
import { teeState } from './tee-label'

const MODELS: ModelInfo[] = [
  { id: 'zai-org/GLM-5.3', pricing: { prompt: 1.225, completion: 3.85 }, context_length: 200_000 },
  { id: 'Qwen/Qwen3.6-27B-TEE', pricing: { prompt: 0.1, completion: 0.4 }, supports_reasoning: true, confidential_compute: true },
  { id: 'deepseek-ai/DeepSeek-V4-Pro-0813', pricing: { prompt: 0.85, completion: 2.65 } },
  { id: 'moonshotai/Kimi-K2.6-TEE' },
]

function open(props: Partial<React.ComponentProps<typeof ModelSelect>> = {}) {
  const onChange = vi.fn()
  const onFavoriteToggle = vi.fn()
  render(
    <ModelSelect
      value="Qwen/Qwen3.6-27B-TEE"
      onChange={onChange}
      models={MODELS}
      favoriteModels={[]}
      onFavoriteToggle={onFavoriteToggle}
      {...props}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: /Qwen3.6-27B-TEE/ }))
  return { onChange, onFavoriteToggle }
}

const rowIds = () => screen.getAllByTestId('model-id').map((el) => el.textContent)

describe('ModelSelect', () => {
  it('lists models alphabetically by the name each row shows, with the price per 1M tokens on every row', () => {
    open()
    expect(rowIds()).toEqual([
      'deepseek-ai/DeepSeek-V4-Pro-0813',
      'zai-org/GLM-5.3',
      'moonshotai/Kimi-K2.6-TEE',
      'Qwen/Qwen3.6-27B-TEE',
    ])
    const prices = screen.getAllByTestId('model-price').map((el) => el.textContent)
    expect(prices).toEqual(['$0.85/$2.65 per 1M', '$1.225/$3.85 per 1M', 'price unknown', '$0.10/$0.40 per 1M'])
    expect(screen.getByText('200k ctx')).toBeInTheDocument()
    expect(screen.getByText('62%')).toBeInTheDocument()
  })

  it('puts favorites first and toggles a favorite without choosing the model', () => {
    const { onChange, onFavoriteToggle } = open({ favoriteModels: ['zai-org/GLM-5.3'] })
    expect(rowIds()[0]).toBe('zai-org/GLM-5.3')
    expect(screen.getByText('Favorites')).toBeInTheDocument()
    expect(screen.getByText('All models')).toBeInTheDocument()

    const firstRow = document.querySelector('[data-index="0"]') as HTMLElement
    fireEvent.click(within(firstRow).getByRole('button', { name: /Remove zai-org\/GLM-5.3 from favorites/ }))
    expect(onFavoriteToggle).toHaveBeenCalledWith('zai-org/GLM-5.3', false)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('chooses a model by click and by keyboard, and filters by search', () => {
    const { onChange } = open()
    fireEvent.click(screen.getByText('deepseek-ai/DeepSeek-V4-Pro-0813'))
    expect(onChange).toHaveBeenCalledWith('deepseek-ai/DeepSeek-V4-Pro-0813')

    fireEvent.click(screen.getByRole('button', { name: /Qwen3.6-27B-TEE/ }))
    const search = screen.getByRole('textbox', { name: 'Search models' })
    fireEvent.change(search, { target: { value: 'glm' } })
    expect(rowIds()).toEqual(['zai-org/GLM-5.3'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith('zai-org/GLM-5.3')
  })

  it('shows the live Chutes balance and an Add funds link in the header', async () => {
    open()
    const header = screen.getByTestId('model-select-balance')
    await waitFor(() => expect(header).toHaveTextContent('$12.40'))
    expect(within(header).getByRole('link', { name: /Add funds/ })).toHaveAttribute('href', 'https://chutes.ai/top-up')
  })

  it('falls back to the known billing page for a top-up link off chutes.ai', async () => {
    vi.mocked(api.getChutesBalance).mockResolvedValueOnce({ connected: true, balance_usd: 3, top_up_url: 'https://other.example/pay' })
    useChutesBalanceStore.getState().reset()
    open()
    const header = screen.getByTestId('model-select-balance')
    await waitFor(() => expect(header).toHaveTextContent('$3.00'))
    expect(within(header).getByRole('link', { name: /Add funds/ })).toHaveAttribute('href', 'https://chutes.ai/app/api/billing-balance')
  })

  it('shows every model’s whole name with its org under it, and the whole id as the row’s title', () => {
    open({ models: [...MODELS, { id: 'dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE' }, { id: 'plain-model' }] })
    const row = (id: string) => screen.getAllByRole('option').find((option) => within(option).getByTestId('model-id').textContent === id)!
    const long = row('dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE')
    expect(within(long).getByTestId('model-name')).toHaveTextContent(/^DeepSeek-V4\.1-Flash-1214-UNCENSORED-TEE$/)
    expect(within(long).getByTestId('model-org')).toHaveTextContent(/^dealignai$/)
    expect(within(long).getByTestId('model-name').className).not.toMatch(/truncate/)
    // Screen readers get the whole id once (no title on the row); the visible name carries it as the tooltip.
    expect(long).toHaveAccessibleName('dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE TEE price unknown —')
    expect(long).not.toHaveAttribute('title')
    expect(within(long).getByTestId('model-name').parentElement).toHaveAttribute('title', 'dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE')
    // Sorted by the shown name, then the org: same-named models from two orgs sit together.
    expect(rowIds().indexOf('dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE')).toBe(rowIds().indexOf('deepseek-ai/DeepSeek-V4-Pro-0813') + 1)
    // An id without an org is shown as it is, once.
    expect(within(row('plain-model')).getByText('plain-model')).toBeVisible()
    expect(within(row('plain-model')).queryByTestId('model-org')).toBeNull()
    // Search matches the whole id, org included.
    fireEvent.change(screen.getByRole('textbox', { name: 'Search models' }), { target: { value: 'dealignai/deepseek' } })
    expect(rowIds()).toEqual(['dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE'])
  })

  it('keeps the trigger to one line at a fixed height: the org gives way before the name, the whole id is the tooltip', () => {
    render(<ModelSelect value="zai-org/GLM-5.3" onChange={vi.fn()} models={MODELS} favoriteModels={[]} onFavoriteToggle={vi.fn()} aria-label="Model" />)
    const trigger = screen.getByRole('button', { name: 'Model: zai-org/GLM-5.3, Non-TEE' })
    expect(trigger).toHaveTextContent('zai-org/GLM-5.3')
    expect(trigger).toHaveClass('h-9', 'whitespace-nowrap')
    expect(within(trigger).getByTitle('zai-org/GLM-5.3')).toBeInTheDocument()
    expect(within(trigger).getByText('zai-org/')).toHaveClass('text-muted', 'truncate', 'shrink-[999]')
    expect(within(trigger).getByText('GLM-5.3')).toHaveClass('truncate')
  })

  it('says TEE or Non-TEE in every row and for the selected model', () => {
    const models = [...MODELS, { id: 'new/Model', confidential_compute: true }]
    const states = () => Object.fromEntries(screen.getAllByRole('option').map((row) => {
      const label = within(row).getByTestId('tee-label')
      return [within(row).getByTestId('model-id').textContent, [label.dataset.tee, label.textContent]]
    }))
    // A session without end-to-end encryption: the catalog's answer, and no claim about encryption.
    open({ models })
    expect(states()).toMatchObject({
      'Qwen/Qwen3.6-27B-TEE': ['tee', 'TEE'],
      'new/Model': ['tee', 'TEE'],
      'zai-org/GLM-5.3': ['non-tee', 'Non-TEE'],
    })
    cleanup()
    const user = vi.spyOn(auth, 'getUser').mockReturnValue({ id: 'u', e2e_inference: true } as ReturnType<typeof auth.getUser>)
    open({ models })
    expect(states()).toMatchObject({
      'Qwen/Qwen3.6-27B-TEE': ['e2e', 'TEE, end-to-end encrypted'],
      // The catalog says TEE, but this build doesn't name its chute.
      'new/Model': ['unsupported', 'TEE · not supported'],
      'zai-org/GLM-5.3': ['non-tee', 'Non-TEE'],
    })
    // The trigger comes first in the page: it shows the selected model.
    expect(screen.getAllByTestId('tee-label')[0]).toHaveTextContent('TEE, end-to-end encrypted')
    cleanup()
    render(<ModelSelect value="zai-org/GLM-5.3" onChange={vi.fn()} models={models} favoriteModels={[]} onFavoriteToggle={vi.fn()} />)
    expect(within(screen.getByRole('button', { name: /GLM-5.3/ })).getByTestId('tee-label')).toHaveTextContent(/^Non-TEE$/)
    user.mockRestore()
  })

  it('names the selected model and its label for screen readers, and drops the label where another model runs', () => {
    const show = (props: Partial<React.ComponentProps<typeof ModelSelect>> = {}) => {
      cleanup()
      render(<ModelSelect value="Qwen/Qwen3.6-27B-TEE" onChange={vi.fn()} models={MODELS} favoriteModels={[]} onFavoriteToggle={vi.fn()} aria-label="Model" {...props} />)
      return screen.getByRole('button')
    }
    expect(show()).toHaveAccessibleName('Model: Qwen/Qwen3.6-27B-TEE, TEE')
    const hidden = show({ showTee: false })
    expect(hidden).toHaveAccessibleName('Model: Qwen/Qwen3.6-27B-TEE')
    expect(within(hidden).queryByTestId('tee-label')).toBeNull()
    expect(show({ value: '' })).toHaveAccessibleName('Model')
    const user = vi.spyOn(auth, 'getUser').mockReturnValue({ id: 'u', e2e_inference: true } as ReturnType<typeof auth.getUser>)
    expect(show()).toHaveAccessibleName('Model: Qwen/Qwen3.6-27B-TEE, TEE, end-to-end encrypted')
    user.mockRestore()
  })

  it('believes the catalog when it says that a model is not a TEE model', () => {
    // This build's list has it, but nothing is verified in this session.
    expect(teeState({ id: 'Qwen/Qwen3.6-27B-TEE', confidential_compute: false })).toBe('non-tee')
    expect(teeState({ id: 'Qwen/Qwen3.6-27B-TEE' })).toBe('tee')
  })

  it('splits a model id into its org and name', () => {
    expect(splitModelId('zai-org/GLM-5.3')).toEqual({ org: 'zai-org', name: 'GLM-5.3' })
    expect(splitModelId('a/b/c')).toEqual({ org: 'a/b', name: 'c' })
    expect(splitModelId('plain')).toEqual({ org: null, name: 'plain' })
    expect(splitModelId('/x')).toEqual({ org: null, name: '/x' })
    expect(splitModelId('x/')).toEqual({ org: null, name: 'x/' })
  })

  it('describes prices and context lengths', () => {
    expect(modelPriceTitle(MODELS[2])).toBe('Billed to your Chutes balance: $0.85 in / $2.65 out per 1M tokens')
    expect(modelPriceTitle({ id: 'x' })).toBe('Billed to your Chutes balance')
    expect(formatContextLength(131_072)).toBe('131k ctx')
    expect(formatContextLength(1_000_000)).toBe('1M ctx')
    expect(formatContextLength(null)).toBeNull()
  })
})
