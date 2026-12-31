import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bundles = vi.hoisted(() => ({
  search: new Map<string, unknown>(),
}))

vi.mock('@/lib/e2e/attest-client', () => ({
  evidenceBundle: vi.fn(async () => null),
  searchEvidenceBundle: vi.fn(async (instanceId: string) => bundles.search.get(instanceId) ?? null),
  verifyListedInstances: vi.fn(),
  verifySearchInstance: vi.fn(),
  stopAttestation: vi.fn(),
}))

import type { InstanceVerdict, SearchVerdict } from '@/lib/e2e/attest-types'
import type { E2ERecord, SearchVmRecord } from '@/lib/message-payload'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { noteSearchVerdict, resetSearchVerdict } from '@/lib/websearch/served'
import { auth } from '@/lib/auth'
import { E2EMessageBadge, E2EStatusLine, VerificationDrawer } from './e2e-status'

const CHAT_ID = 'chat-search'
const FIRST: SearchVmRecord = {
  endpoint_id: 'f3d28571-e2df-4862-b45a-d2112267c8c6',
  instance_id: '5813945712345678901',
  verified_at: '2026-12-19T12:00:00.000Z',
  document_sha256: '1af8d338ec32e9e72389a9524384cacea69f690b267555da3f3ff19698dbdff7',
  entry_index: 0,
  machine_type: 'c3-standard-4',
  image_sha256: '200ce672fc1108c83f9e827b151e8d4c25cb8db4582de69ec068c62e0899d655',
  measurement_key_sha256: 'c'.repeat(64),
  mrtd: 'a7681720dfcd8ab22b26cd42cc772b3f380a29605dda9763e4c2ed5a7ac5d1e85204b33e2df5ced774a208805c07bd64',
  rtmr0: '2ea5b391deeb277e76894e17a6e89273db282b48a0bdc43dc51b071cb928c7c26ab9e25162eab9b2d5f1ad565d4572fc',
  tcb: 'UpToDate',
  verifier: 'test',
}
const SECOND: SearchVmRecord = { ...FIRST, instance_id: '5813945712345678902', verified_at: '2026-12-19T12:10:00.000Z', tcb: 'SWHardeningNeeded' }
const E2E: E2ERecord = { protocol: 'v1', level: 'vm', chute_id: 'chute', instance_id: 'inst-1', verified_at: '2026-12-19T12:00:00.000Z' }

function message(id: string, extras: Partial<Message> = {}): Message {
  return { id, chatId: CHAT_ID, content: id, sender: 'assistant', timestamp: '2026-12-19T12:00:00.000Z', ...extras } as Message
}

function loadChat(messages: Message[]) {
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: CHAT_ID, title: 'Chat', system_prompt: null })
  store.loadChat(CHAT_ID, [{ id: 'u1', chatId: CHAT_ID, content: 'q', sender: 'user', timestamp: '2026-12-19T11:59:00.000Z' } as Message, ...messages], messages.at(-1)?.id ?? 'u1')
}

beforeEach(() => {
  bundles.search.clear()
  resetSearchVerdict()
  useMessageGraphStore.getState().reset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the verification drawer’s web search section', () => {
  it('shows each search VM the open chat’s replies used, most recent first, from the stored records', () => {
    loadChat([message('a1', { parentId: 'u1', search_vms: [FIRST] } as Partial<Message>), message('a2', { search_vms: [FIRST, SECOND] } as Partial<Message>)])
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    const shown = screen.getAllByTestId('search-vm-verdict')
    expect(shown).toHaveLength(2)
    expect(shown[0]!.textContent).toContain(SECOND.instance_id)
    expect(shown[0]!.textContent).toContain('SWHardeningNeeded')
    const first = shown[1]!.textContent!
    expect(first).toContain(FIRST.instance_id)
    expect(first).toContain('1af8d338ec32e9e7…, entry 0 (c3-standard-4)')
    expect(first).toContain('MRTD a7681720dfcd8ab2…')
    expect(first).toContain('RTMR0 2ea5b391deeb277e…')
    expect(first).toContain(FIRST.image_sha256)
    expect(first).toContain(FIRST.measurement_key_sha256)
    expect(first).toContain('UpToDate')
  })

  it('has no web search section in a chat whose replies used none', () => {
    loadChat([message('a1')])
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    expect(screen.queryByTestId('search-vms')).toBeNull()
    expect(screen.queryByRole('button', { name: /Download evidence/ })).toBeNull()
  })

  it('shows a search VM that did not verify, in words', () => {
    loadChat([message('a1', { search_vms: [FIRST] } as Partial<Message>)])
    const refused = { endpointId: FIRST.endpoint_id, instanceId: '5813945712345678903', verified: false, code: 'measurements_unmatched', verifiedAt: Date.parse('2026-12-19T13:00:00Z') } as SearchVerdict
    act(() => noteSearchVerdict(refused, CHAT_ID))
    const { unmount } = render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    const shown = screen.getByTestId('search-vm-refused').textContent!
    expect(shown).toContain('Not verified: the VM’s registers match no measurement document signed by the pinned key. No query was sent to it.')
    expect(shown).toContain('5813945712345678903')
    expect(shown).not.toContain('measurements_unmatched')
    unmount()
    // Another chat's refusal is not this chat's.
    act(() => noteSearchVerdict(refused, 'another-chat'))
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    expect(screen.queryByTestId('search-vm-refused')).toBeNull()
    expect(screen.getAllByTestId('search-vm-verdict')).toHaveLength(1)
  })

  it('names the signing key by its fingerprint when this build no longer pins it', async () => {
    const pinned = { ...SECOND, measurement_key_sha256: 'e7df63e4f8cf162bd4f90063701a7adee733021536c5028ca6d00bdf40348343' }
    loadChat([message('a1', { search_vms: [FIRST, pinned] } as Partial<Message>)])
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    await waitFor(() => expect(screen.getAllByTestId('search-vm-verdict')[0]!.textContent).toContain('Verified: the VM’s registers match a measurement document signed by the pinned key'))
    expect(screen.getAllByTestId('search-vm-verdict')[1]!.textContent).toContain('Verified: the VM’s registers match a measurement document signed by key cccccccccccccccc…')
  })

  it('downloads each VM’s evidence from this tab, or the reply’s record of it, for every VM the chat used', async () => {
    const more = [3, 4, 5].map((n) => ({ ...FIRST, instance_id: `581394571234567890${n}`, verified_at: `2026-12-19T11:5${n}:00.000Z` }))
    loadChat([message('a1', { search_vms: [FIRST, SECOND, ...more] } as Partial<Message>)])
    bundles.search.set(SECOND.instance_id, { format: 'chutes-chat.search-vm-evidence.v1', instance_id: SECOND.instance_id })
    let saved: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved = blob as Blob
      return 'blob:evidence'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={null} />)
    // Four are shown; the download has all five.
    expect(screen.getAllByTestId('search-vm-verdict')).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: /Download evidence/ }))
    await waitFor(() => expect(click).toHaveBeenCalled())
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(saved!)
    })
    const contents = JSON.parse(text)
    expect(contents.web_search).toEqual([
      { format: 'chutes-chat.search-vm-evidence.v1', instance_id: SECOND.instance_id },
      { format: 'chutes-chat.search-vm-record.v1', record: FIRST },
      ...[...more].reverse().map((record) => ({ format: 'chutes-chat.search-vm-record.v1', record })),
    ])
  })
})

describe('the verification drawer’s evidence', () => {
  it('is dated by its day too: it is as old as the instance', () => {
    const at = new Date(2026, 11, 28, 15, 5).getTime()
    const verdict = { instanceId: 'inst-1', verified: true, level: 'strong', verifiedAt: Date.now(), bucket: at / 300_000, gpuMode: null, gpus: null } as InstanceVerdict
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={verdict} />)
    expect(screen.getByText('Evidence').nextElementSibling!.textContent).toMatch(/^Dec 28, 3:05\sPM–3:10\sPM, verified just now$/)
  })
})

describe('the verification drawer’s GPUs', () => {
  it.each([
    { gpuMode: 'ppcie-per-gpu', count: 8, shown: '8 of 8 GPUs attested by NVIDIA (ppcie-per-gpu)' },
    { gpuMode: 'none', count: 1, shown: '1 of 1 GPUs attested by NVIDIA' },
  ])('shows "$shown" for the mode $gpuMode', ({ gpuMode, count, shown }) => {
    const verdict = { instanceId: 'inst-1', verified: true, level: 'strong', verifiedAt: Date.now(), bucket: null, gpuMode, gpus: { attested: count, total: count } } as InstanceVerdict
    render(<VerificationDrawer isOpen onClose={() => {}} model="m" verdict={verdict} />)
    expect(screen.getByTestId('e2e-gpus').textContent).toBe(shown)
  })
})

describe('the reply badge', () => {
  it('names the search VMs the reply’s turn used', () => {
    render(<E2EMessageBadge message={{ sender: 'assistant', content: 'a', e2e: E2E, search_vms: [FIRST] }} />)
    const title = screen.getByTestId('e2e-badge').getAttribute('title')!
    expect(title).toContain(`Web search: VM ${FIRST.instance_id}, image 200ce672fc11…, verified`)
  })
})

describe('an incognito chat', () => {
  const INCOGNITO = 'incognito-5d1c9a2e-0f4b-4e8e-9a51-6b7f2c3d4e5f'

  it('labels a reply that is not end-to-end encrypted without calling it stored', () => {
    vi.spyOn(auth, 'getUser').mockReturnValue({ id: 'u', e2e_inference: true } as ReturnType<typeof auth.getUser>)
    render(<E2EMessageBadge message={{ sender: 'assistant', content: 'a', chatId: INCOGNITO }} />)
    expect(screen.getByTestId('stored-badge')).toHaveTextContent('not end-to-end encrypted')
    cleanup()
    render(<E2EMessageBadge message={{ sender: 'assistant', content: 'a', chatId: CHAT_ID }} />)
    expect(screen.getByTestId('stored-badge')).toHaveTextContent('stored encrypted')
  })

  it('the status line of a model that is not TEE says how it runs, not how it is stored', () => {
    vi.spyOn(auth, 'getUser').mockReturnValue({ id: 'u', e2e_inference: true } as ReturnType<typeof auth.getUser>)
    render(<E2EStatusLine model="zai-org/GLM-5.3" info={{ confidential_compute: false }} incognito />)
    const line = screen.getByTestId('e2e-status')
    expect(line).toHaveAttribute('data-privacy', 'stored')
    expect(line).toHaveTextContent('Not end-to-end encrypted: the model’s servers can read this chat.')
    expect(line.textContent).not.toMatch(/stored/)
  })
})

