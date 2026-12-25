import { create } from 'zustand'
import type { ImageModel, MediaModel } from '@/lib/api'
import type {
  ChatUISettings,
  ContextTrimStrategy,
  ModelInfo,
  MultiModelConfigEntry,
  SummaryRefreshStrategy,
} from '@/lib/types'
import { DEFAULT_CHAT_UI_SETTINGS } from '@/lib/types'
import { DEFAULT_CHAT_MODEL } from '@/lib/model-fallback'

/**
 * The working model/sampling/context/UI preferences for the open chat (in a
 * store so the settings panel, composer and message operations share it).
 * No persist middleware: the few UI-memory keys are hydrated from
 * localStorage after mount to avoid SSR hydration mismatches.
 */

export type ChatViewMode = 'list' | 'flow' | 'tree'
export type ComposerMode = 'chat' | 'image' | 'video'

/** The composer's tool toggles, kept per chat. */
export interface ChatTools {
  webSearchEnabled: boolean
  imageToolEnabled: boolean
}
/** The tools key of the new-chat screen (before its chat exists). */
export const NEW_CHAT_TOOLS_KEY = 'new'
const NO_TOOLS: ChatTools = { webSearchEnabled: false, imageToolEnabled: false }

export interface PreferencesState {
  // Model
  availableModels: ModelInfo[]
  modelsLoaded: boolean
  selectedModel: string
  /** Sampling values per model id (only "adjusted" keys are sent). */
  modelSamplingParams: Record<string, Record<string, number | undefined>>
  modelManuallyAdjustedParams: Record<string, Set<string>>
  reasoningEnabled: boolean
  stripReasoningFromHistory: boolean
  usePrimaryModelForRerolls: boolean
  discardOriginalOnReroll: boolean

  // Multi-model compare
  multiModelEnabled: boolean
  primaryModelRequests: number
  multiModelConfig: MultiModelConfigEntry[]

  // Context management
  contextTrimStrategy: ContextTrimStrategy
  contextTrimTargetPercent: number | null
  contextTrimMessageCount: number | null
  contextSummarizePercent: number
  contextSummarizeMessageCount: number | null
  contextSummarizeEveryNMessages: number | null
  contextMaxTokens: number | null
  contextSummaryModel: string | null
  contextSummaryTemperature: number | null
  contextSummaryRefreshStrategy: SummaryRefreshStrategy

  // Appearance
  chatUISettings: Required<ChatUISettings>

  // Composer tools and image mode
  /** Offer web search to tool-capable models (the open chat's toggle). */
  webSearchEnabled: boolean
  /** Offer the generate_image tool to tool-capable models (the open chat's toggle). */
  imageToolEnabled: boolean
  /**
   * Tool toggles per chat, in memory for this session only (never stored):
   * a new chat starts with every tool off, and switching chats brings back
   * that chat's toggles. `toolsChatKey` is the open chat's id, or
   * NEW_CHAT_TOOLS_KEY on the new-chat screen.
   */
  toolsChatKey: string
  toolsByChat: Record<string, ChatTools>
  /** `image`: the composer generates/edits images with an image model. */
  composerMode: ComposerMode
  imageModels: ImageModel[]
  imageModelsLoaded: boolean
  selectedImageModel: string | null
  /**
   * Media models (`/models/media`): video models for video
   * mode, image models added to image mode. Empty until the catalog lists
   * them, which hides video mode.
   */
  mediaModels: MediaModel[]
  mediaModelsLoaded: boolean
  selectedVideoModel: string | null
  /** The video choices; null is the model's default. */
  videoDuration: number | null
  videoResolution: string | null
  videoAspectRatio: string | null
  videoSound: boolean

  // UI memory (persisted locally)
  viewMode: ChatViewMode
  sidebarOpen: boolean
  settingsLastTab: string

  set: (updates: Partial<Omit<PreferencesState, PreferencesAction>>) => void
  /** Change the open chat's tool toggles (and remember them for that chat). */
  setChatTools: (patch: Partial<ChatTools>) => void
  /**
   * Show the tool toggles of `key` (a chat id, or NEW_CHAT_TOOLS_KEY):
   * its remembered toggles, or all off. `carryOver` keeps the current
   * toggles and files them under `key` (the new-chat screen's first message
   * just created this chat). `fresh` starts `key` with every tool off.
   */
  selectChatTools: (key: string, options?: { carryOver?: boolean; fresh?: boolean }) => void
  reset: () => void
}

type PreferencesAction = 'set' | 'setChatTools' | 'selectChatTools' | 'reset'

const initialState = {
  availableModels: [] as ModelInfo[],
  modelsLoaded: false,
  selectedModel: DEFAULT_CHAT_MODEL,
  modelSamplingParams: {} as Record<string, Record<string, number | undefined>>,
  modelManuallyAdjustedParams: {} as Record<string, Set<string>>,
  reasoningEnabled: true,
  stripReasoningFromHistory: true,
  usePrimaryModelForRerolls: true,
  discardOriginalOnReroll: false,

  multiModelEnabled: false,
  primaryModelRequests: 1,
  multiModelConfig: [] as MultiModelConfigEntry[],

  contextTrimStrategy: 'summarize' as ContextTrimStrategy,
  contextTrimTargetPercent: null as number | null,
  contextTrimMessageCount: null as number | null,
  contextSummarizePercent: 50,
  contextSummarizeMessageCount: null as number | null,
  contextSummarizeEveryNMessages: null as number | null,
  contextMaxTokens: null as number | null,
  contextSummaryModel: null as string | null,
  contextSummaryTemperature: null as number | null,
  contextSummaryRefreshStrategy: 'incremental' as SummaryRefreshStrategy,

  chatUISettings: DEFAULT_CHAT_UI_SETTINGS,

  webSearchEnabled: false,
  imageToolEnabled: false,
  toolsChatKey: NEW_CHAT_TOOLS_KEY,
  toolsByChat: {} as Record<string, ChatTools>,
  composerMode: 'chat' as ComposerMode,
  imageModels: [] as ImageModel[],
  imageModelsLoaded: false,
  selectedImageModel: null as string | null,
  mediaModels: [] as MediaModel[],
  mediaModelsLoaded: false,
  selectedVideoModel: null as string | null,
  videoDuration: null as number | null,
  videoResolution: null as string | null,
  videoAspectRatio: null as string | null,
  videoSound: true,

  viewMode: 'list' as ChatViewMode,
  sidebarOpen: true,
  settingsLastTab: 'ai',
}

const STORAGE_KEY = 'chutes_chat_ui_memory'
// The tool toggles are per chat and in memory only (toolsByChat): a
// browser-wide remembered toggle would switch web search on in every new chat.
const PERSISTED_KEYS = [
  'viewMode', 'sidebarOpen', 'settingsLastTab', 'composerMode', 'selectedImageModel',
] as const

function readPersisted(): Partial<typeof initialState> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of PERSISTED_KEYS) {
      if (parsed[key] !== undefined) result[key] = parsed[key]
    }
    if (result.viewMode !== 'list' && result.viewMode !== 'flow' && result.viewMode !== 'tree') delete result.viewMode
    if (result.composerMode !== 'chat' && result.composerMode !== 'image' && result.composerMode !== 'video') delete result.composerMode
    if ('sidebarOpen' in result && typeof result.sidebarOpen !== 'boolean') delete result.sidebarOpen
    // `${kind}:${id}` (image model ids are unique per kind only).
    if ('selectedImageModel' in result && !(typeof result.selectedImageModel === 'string' && /^(generate|edit):/.test(result.selectedImageModel))) {
      delete result.selectedImageModel
    }
    return result as Partial<typeof initialState>
  } catch {
    return {}
  }
}

function persist(state: Record<string, unknown>) {
  if (typeof window === 'undefined') return
  try {
    const toSave: Record<string, unknown> = {}
    for (const key of PERSISTED_KEYS) toSave[key] = state[key]
    localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave))
  } catch {
    // storage unavailable
  }
}

export const usePreferencesStore = create<PreferencesState>()((set, get) => ({
  ...initialState,
  set: (updates) => {
    set(updates)
    if (PERSISTED_KEYS.some((k) => k in updates)) persist({ ...get(), ...updates })
  },
  setChatTools: (patch) => {
    const state = get()
    const tools: ChatTools = {
      webSearchEnabled: patch.webSearchEnabled ?? state.webSearchEnabled,
      imageToolEnabled: patch.imageToolEnabled ?? state.imageToolEnabled,
    }
    set({ ...tools, toolsByChat: { ...state.toolsByChat, [state.toolsChatKey]: tools } })
  },
  selectChatTools: (key, options) => {
    const state = get()
    const current: ChatTools = { webSearchEnabled: state.webSearchEnabled, imageToolEnabled: state.imageToolEnabled }
    const tools = options?.carryOver ? current : options?.fresh ? NO_TOOLS : state.toolsByChat[key] ?? NO_TOOLS
    const toolsByChat = { ...state.toolsByChat }
    if (options?.carryOver || options?.fresh) toolsByChat[key] = tools
    set({ ...tools, toolsChatKey: key, toolsByChat })
  },
  reset: () => set({ ...initialState, modelSamplingParams: {}, modelManuallyAdjustedParams: {}, toolsByChat: {} }),
}))

/** Apply the locally persisted UI memory. Call once after mount. */
export function hydratePreferencesFromStorage(): void {
  const persisted = readPersisted()
  if (Object.keys(persisted).length > 0) usePreferencesStore.setState(persisted)
}
