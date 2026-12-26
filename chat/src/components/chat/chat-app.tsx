import React from 'react'
import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { applyChatModelSettings, snapshotModelSettings } from '@/lib/chat-settings'
import { isIncognitoChatId, newIncognitoChat } from '@/lib/incognito'
import { discardIncognitoData } from '@/lib/incognito-cleanup'
import { createChat, deleteChat, fetchChat, renameChat, MAX_TITLE_LENGTH } from '@/lib/chat-actions'
import { clearAllDrafts } from '@/lib/hooks/useDraftState'
import { loadModelFallbackNotices, planModelFallback, saveModelFallbackNotices } from '@/lib/model-fallback'
import { resolveRequestedModel, takeRequestedModel } from '@/lib/requested-model'
import {
  chatDisplayTitle,
  deriveFinalizedChatPreview,
  loadChatListPage,
  useChatListStore,
} from '@/lib/stores/chatListStore'
import { useChutesBalanceStore } from '@/lib/stores/chutesBalanceStore'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import * as messageOps from '@/lib/stores/messageOperations'
import { useMessageSelectionStore } from '@/lib/stores/messageSelectionStore'
import { useImageGenerationStore } from '@/lib/stores/imageGenerationStore'
import { hydratePreferencesFromStorage, NEW_CHAT_TOOLS_KEY, usePreferencesStore } from '@/lib/stores/preferencesStore'
import { loadUserSettings, saveThemePreference, useUserSettingsStore } from '@/lib/stores/userSettingsStore'
import type { Chat, ThemeMode } from '@/lib/types'
import { applyThemeMode } from '@/lib/theme'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { webSearchAvailable } from '@/lib/encryption-bootstrap'
import { useEncryption } from '../encryption-provider'
import { checkUnwatchedJobs } from '@/lib/media-jobs'
import { chatsWithVideos, SIGN_OUT_WARNING, videoHints } from '@/lib/pending-video-jobs'
import { useMediaJobStore } from '@/lib/stores/mediaJobStore'
import { useDialogs } from '../dialogs'
import { cn } from '../ui'
import { ChatInterface } from './chat-interface'
import { ChatSidebar } from './chat-sidebar'
import { SearchDialog, type SearchTarget } from '../search/search-dialog'
import { getLocalSearchIndex, startLocalSearch, stopLocalSearch } from '@/lib/search/search-controller'

const CHAT_PARAM = 'c'
/** `?m=<message id>`: show this message once the chat opens (library links). */
const MESSAGE_PARAM = 'm'

function readChatParam(): string | null {
  if (typeof window === 'undefined') return null
  return new URLSearchParams(window.location.search).get(CHAT_PARAM)
}

function readMessageParam(): string | null {
  if (typeof window === 'undefined') return null
  return new URLSearchParams(window.location.search).get(MESSAGE_PARAM)
}

function writeChatParam(chatId: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (chatId) url.searchParams.set(CHAT_PARAM, chatId)
  else url.searchParams.delete(CHAT_PARAM)
  url.searchParams.delete(MESSAGE_PARAM)
  window.history.replaceState(window.history.state, '', url)
}

/**
 * Apply the account's Appearance theme to <html> (lib/theme.ts) once its
 * settings have loaded; until then the page keeps the theme the root
 * layout rendered from this browser's cookie, so nothing flashes.
 */
function useTheme(theme: ThemeMode, fontSize: number) {
  const settingsLoaded = useUserSettingsStore((s) => s.loaded)
  React.useEffect(() => {
    if (settingsLoaded) applyThemeMode(theme)
  }, [theme, settingsLoaded])
  React.useEffect(() => {
    document.documentElement.style.setProperty('--chat-font-size', `${fontSize}px`)
  }, [fontSize])
}

/**
 * The signed-in, unlocked app: wires message operations to the stores and
 * dialogs, loads settings, models and the chat list, and owns which chat
 * is open (`?c=<id>`), and whether the new chat is incognito (lib/incognito.ts:
 * never stored, never in the URL or the chat list, gone once left).
 */
export function ChatApp() {
  const { user, readyEpoch, signOut } = useEncryption()
  const dialogs = useDialogs()
  const creds = React.useMemo<EncryptionCredentials | null>(() => (user ? { userId: user.id } : null), [user])
  const videoJobs = useMediaJobStore((s) => s.jobs)
  // The chats with a video to come, looked up again when a job starts or ends, and after every check: another tab may have
  // stored or forgotten one meanwhile, and a file expires.
  const [videoChecks, setVideoChecks] = React.useState(0)
  const videoChats = React.useMemo(() => (user ? videoHints(user.id, new Set(Object.values(videoJobs).map((job) => job.requestId))) : undefined), [user, videoJobs, videoChecks])
  React.useEffect(() => {
    if (!user) return
    let gone = false
    const check = async () => {
      if (document.visibilityState === 'hidden') return
      const live = new Set(Object.values(useMediaJobStore.getState().jobs).map((job) => job.requestId))
      await checkUnwatchedJobs(user.id, live)
      if (!gone) setVideoChecks((count) => count + 1)
    }
    void check()
    const timer = setInterval(() => void check(), 60_000)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [user])
  // Signing out forgets the video jobs kept in this browser.
  const leave = async () => {
    if (user && chatsWithVideos(user.id).size > 0 && !await dialogs.showConfirm(SIGN_OUT_WARNING, { title: 'Sign out', confirmText: 'Sign out', type: 'warning' })) return
    await signOut()
  }
  const currentChat = useMessageGraphStore((s) => s.currentChat)
  const sidebarOpen = usePreferencesStore((s) => s.sidebarOpen)
  const ui = usePreferencesStore((s) => s.chatUISettings)
  const modelsLoaded = usePreferencesStore((s) => s.modelsLoaded)
  const availableModels = usePreferencesStore((s) => s.availableModels)
  const [openingChat, setOpeningChat] = React.useState(false)
  // A stored chat is being created for the new-chat screen's first message: the incognito switch waits.
  const [creatingChat, setCreatingChat] = React.useState(false)
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [billingError, setBillingError] = React.useState<api.SseErrorKind | null>(null)
  // On for the new-chat screen once the user turns incognito on, and for the incognito chat its first message starts.
  const [incognito, setIncognito] = React.useState(false)
  const openSeq = React.useRef(0)
  useTheme(ui.theme, ui.font_size)

  // Message operations read everything live from the stores.
  const [opsReady, setOpsReady] = React.useState(false)
  React.useEffect(() => {
    messageOps.initMessageOperations({
      getCredentials: () => {
        const u = auth.getUser()
        return u ? { userId: u.id } : null
      },
      getModel: () => usePreferencesStore.getState().selectedModel,
      getModelParams: () => {
        const p = usePreferencesStore.getState()
        return p.modelSamplingParams[p.selectedModel] ?? {}
      },
      getAdjustedParams: () => {
        const p = usePreferencesStore.getState()
        return p.modelManuallyAdjustedParams[p.selectedModel] ?? new Set<string>()
      },
      getReasoningEnabled: () => usePreferencesStore.getState().reasoningEnabled,
      getStripReasoningFromHistory: () => usePreferencesStore.getState().stripReasoningFromHistory,
      getAvailableModels: () => usePreferencesStore.getState().availableModels,
      getUsePrimaryModelForRerolls: () => usePreferencesStore.getState().usePrimaryModelForRerolls,
      getMultiModelEnabled: () => usePreferencesStore.getState().multiModelEnabled,
      getMultiModelConfig: () => usePreferencesStore.getState().multiModelConfig,
      getPrimaryModelRequests: () => usePreferencesStore.getState().primaryModelRequests,
      getTools: () => {
        const p = usePreferencesStore.getState()
        // The image tool uses the image model picked in image mode, by kind
        // (unset: the server's default of each kind).
        const picked = p.imageModels.find((m) => `${m.kind}:${m.id}` === p.selectedImageModel)
        return {
          // Never a search flag when the backend doesn't offer search.
          web_search: p.webSearchEnabled && webSearchAvailable(auth.getUser()),
          generate_image: p.imageToolEnabled,
          ...(p.imageToolEnabled && picked?.kind === 'generate' ? { image_model: picked.id } : {}),
          ...(p.imageToolEnabled && picked?.kind === 'edit' ? { image_edit_model: picked.id } : {}),
        }
      },
      showAlert: dialogs.showAlert,
      showConfirm: dialogs.showConfirm,
      showChoice: dialogs.showChoice,
      onBillingError: (kind) => {
        setBillingError(kind)
        void useChutesBalanceStore.getState().refresh(true)
      },
      onReplyStored: (chatId) => {
        setBillingError(null)
        // Chutes settles the charge right after the stream ends.
        setTimeout(() => void useChutesBalanceStore.getState().refresh(true), 1500)
        const s = useMessageGraphStore.getState()
        if (s.chatId === chatId) {
          const preview = deriveFinalizedChatPreview(s.nodes, s.activeLeafId)
          if (preview) useChatListStore.getState().updateFinalizedPreview(chatId, preview)
        }
      },
    })
    setOpsReady(true)
  }, [dialogs])

  // A stored chat became the open one (its first message, or a chat opened while the switch was pressed): the switch
  // goes off, and whatever the incognito composer held is dropped.
  React.useEffect(() => {
    if (currentChat && !isIncognitoChatId(currentChat.id)) {
      setIncognito(false)
      discardIncognitoData()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentChat?.id])

  // Plaintext lives only in memory: drop it when the app unmounts (lock,
  // sign-out), and drop the local drafts on sign-out.
  React.useEffect(() => {
    const unsubscribe = auth.onAuthCleared(() => clearAllDrafts())
    return () => {
      unsubscribe()
      useMessageGraphStore.getState().reset()
      discardIncognitoData()
      useChatListStore.getState().reset()
      useUserSettingsStore.getState().reset()
      useMessageSelectionStore.getState().exit()
      useChutesBalanceStore.getState().reset()
      usePreferencesStore.getState().set({
        webSearchEnabled: false, imageToolEnabled: false, toolsChatKey: NEW_CHAT_TOOLS_KEY, toolsByChat: {},
      })
      messageOps.resetMessageOperationsState()
      api.clearModelCache()
    }
  }, [])

  const applyDefaults = React.useCallback((chatSettings: Chat['model_settings']) => {
    const settings = useUserSettingsStore.getState()
    applyChatModelSettings(chatSettings, settings.defaultModelSettings, settings.contextDefaults, settings.modelPresets)
  }, [])

  /**
   * Leave the open chat (or the new-chat screen). A reply still streaming in a stored chat finishes and is stored
   * there; an incognito chat has nowhere to put one, so its calls are stopped. Whatever incognito kept in memory (the
   * chat, its files, the composer's incognito files) is discarded.
   */
  const leaveOpenChat = React.useCallback(() => {
    const graph = useMessageGraphStore.getState()
    if (isIncognitoChatId(graph.chatId)) {
      graph.reset()
      const prefs = usePreferencesStore.getState()
      prefs.set({ toolsByChat: Object.fromEntries(Object.entries(prefs.toolsByChat).filter(([key]) => !isIncognitoChatId(key))) })
    } else {
      graph.reset({ keepInFlightStream: true })
    }
    discardIncognitoData()
    setIncognito(false)
  }, [])

  const startNewChat = React.useCallback(() => {
    openSeq.current += 1
    setOpeningChat(false)
    useImageGenerationStore.getState().reset()
    leaveOpenChat()
    applyDefaults(null)
    // A new chat starts with every tool off.
    usePreferencesStore.getState().selectChatTools(NEW_CHAT_TOOLS_KEY, { fresh: true })
    writeChatParam(null)
  }, [applyDefaults, leaveOpenChat])

  const openChat = React.useCallback(async (chatId: string): Promise<boolean> => {
    if (!creds) return false
    const graph = useMessageGraphStore.getState()
    if (graph.currentChat?.id === chatId && graph.chatId === chatId) return true
    const seq = ++openSeq.current
    setOpeningChat(true)
    useMessageSelectionStore.getState().exit()
    useImageGenerationStore.getState().reset()
    // This chat's tool toggles (as left earlier in this session, else off).
    usePreferencesStore.getState().selectChatTools(chatId)
    writeChatParam(chatId)
    // Show the list's copy right away (title), then the full chat.
    const listed = useChatListStore.getState().findChat(chatId)
    leaveOpenChat()
    if (listed) useMessageGraphStore.getState().setCurrentChat(listed)
    try {
      const chat = await fetchChat(chatId, creds)
      if (seq !== openSeq.current) return false
      useMessageGraphStore.getState().setCurrentChat(chat)
      applyDefaults(chat.model_settings)
      await messageOps.loadChat(chatId, null, chat)
      return seq === openSeq.current
    } catch (err) {
      if (seq !== openSeq.current) return false
      console.error('Failed to open chat:', err)
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to open the chat.', { type: 'error' })
      startNewChat()
      return false
    } finally {
      if (seq === openSeq.current) setOpeningChat(false)
    }
  }, [creds, applyDefaults, dialogs, startNewChat, leaveOpenChat])

  /**
   * The new chat a "Chat with this model" link asked for: that chat model, or image mode with that image model. A
   * model neither list has keeps the default, quietly; so does anything the user did while the lists loaded (opened or
   * started a chat, switched the composer mode). The model picker has nothing to pick until the model list is in.
   */
  const startWithRequestedModel = React.useCallback(async (requested: string, stale: () => boolean) => {
    const untouched = { seq: openSeq.current, mode: usePreferencesStore.getState().composerMode }
    const chatModels = await api.getAvailableModels().catch(() => [])
    let found = resolveRequestedModel(requested, chatModels)
    let imageModels: api.ImageModel[] = []
    if (!found) {
      imageModels = (await api.getImageModels().catch(() => null))?.models ?? []
      found = resolveRequestedModel(requested, [], imageModels)
    }
    const prefs = usePreferencesStore.getState()
    if (!found || stale() || useMessageGraphStore.getState().chatId || openSeq.current !== untouched.seq ||
      prefs.composerMode !== untouched.mode) return
    if (found.kind === 'chat') {
      prefs.set({ composerMode: 'chat' })
      applyDefaults({ model: found.id })
    } else {
      prefs.set({ composerMode: 'image', imageModels, imageModelsLoaded: true, selectedImageModel: api.imageModelKey(found.model) })
    }
  }, [applyDefaults])

  // Load settings, models, the chat list, then the chat in the URL.
  React.useEffect(() => {
    if (!creds || !opsReady) return
    let cancelled = false
    hydratePreferencesFromStorage()
    if (window.innerWidth < 768) usePreferencesStore.getState().set({ sidebarOpen: false })
    ;(async () => {
      try {
        await loadUserSettings(creds)
      } catch (err) {
        console.warn('Failed to load settings:', err)
      }
      if (cancelled) return
      const fromUrl = readChatParam()
      const messageFromUrl = readMessageParam()
      // A "Chat with this model" link (lib/requested-model.ts): used once, and only for a new chat.
      const requested = takeRequestedModel()
      if (fromUrl) {
        void openChat(fromUrl).then((opened) => {
          if (opened && messageFromUrl) void showMessage(messageFromUrl)
        })
      } else {
        applyDefaults(null)
        if (requested) await startWithRequestedModel(requested, () => cancelled)
      }
    })()
    api.getAvailableModels()
      .then((models) => {
        if (!cancelled) usePreferencesStore.getState().set({ availableModels: models, modelsLoaded: true })
      })
      .catch((err) => {
        if (cancelled) return
        // Keep chatting possible with the selected model.
        usePreferencesStore.getState().set({ modelsLoaded: true })
        dialogs.showAlert(err instanceof Error ? err.message : 'Failed to load the model list.', { type: 'error' })
      })
    void loadChatListPage(creds, 0)
    void useChutesBalanceStore.getState().refresh()
    return () => {
      cancelled = true
    }
    // readyEpoch: re-run after an unlock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creds, opsReady, readyEpoch])

  // Local search: index what's decrypted, backfill the rest, Ctrl/Cmd+K.
  React.useEffect(() => {
    if (!creds || !opsReady) return
    void startLocalSearch(creds)
    return () => stopLocalSearch()
  }, [creds, opsReady, readyEpoch])

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A model that left the catalog is swapped for the default (once-per-chat notice).
  const fallbackNotices = React.useRef<Set<string> | null>(null)
  React.useEffect(() => {
    if (!modelsLoaded || !user) return
    if (!fallbackNotices.current) fallbackNotices.current = loadModelFallbackNotices(user.id)
    const prefs = usePreferencesStore.getState()
    const plan = planModelFallback({
      selected: prefs.selectedModel,
      available: availableModels,
      // An incognito chat's model is swapped quietly: its notice would be remembered in this browser's storage.
      chatId: isIncognitoChatId(currentChat?.id) ? null : currentChat?.id,
      chatModel: currentChat?.model_settings?.model,
      defaultModel: useUserSettingsStore.getState().defaultModelSettings?.model,
      notified: fallbackNotices.current,
    })
    if (!plan) return
    prefs.set({ selectedModel: plan.replacement })
    if (plan.notice) {
      dialogs.showAlert(plan.notice, { type: 'warning' })
      saveModelFallbackNotices(user.id, fallbackNotices.current)
    }
  }, [modelsLoaded, availableModels, currentChat?.id, currentChat?.model_settings?.model, user, dialogs])

  const createChatForFirstMessage = React.useCallback(async (): Promise<Chat | null> => {
    if (incognito) {
      // In memory only: no request, no URL, no chat list entry.
      const chat = newIncognitoChat(snapshotModelSettings())
      openSeq.current += 1
      usePreferencesStore.getState().selectChatTools(chat.id, { carryOver: true })
      const graph = useMessageGraphStore.getState()
      graph.setCurrentChat(chat)
      graph.loadChat(chat.id, [], null)
      return chat
    }
    setCreatingChat(true)
    try {
      const chat = await createChat(snapshotModelSettings())
      openSeq.current += 1
      // The new-chat screen's tool toggles become this chat's.
      usePreferencesStore.getState().selectChatTools(chat.id, { carryOver: true })
      const graph = useMessageGraphStore.getState()
      graph.setCurrentChat(chat)
      graph.loadChat(chat.id, [], null)
      writeChatParam(chat.id)
      return chat
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to create the chat.', { type: 'error' })
      return null
    } finally {
      setCreatingChat(false)
    }
  }, [dialogs, incognito])

  /**
   * The incognito switch, on the new-chat screen (the model and tools picked there stay): on makes the next chat
   * incognito; off before the first message drops what its composer kept, and off in an incognito chat ends it (after
   * asking, once it has messages).
   */
  const toggleIncognito = React.useCallback(async () => {
    if (!incognito) {
      setIncognito(true)
      return
    }
    const graph = useMessageGraphStore.getState()
    if (!isIncognitoChatId(graph.chatId)) {
      discardIncognitoData()
      setIncognito(false)
      return
    }
    if (graph.nodes.size > 0) {
      const ok = await dialogs.showConfirm(
        'End this incognito chat? Its messages are gone once it ends.',
        { title: 'End incognito chat', confirmText: 'End chat', type: 'warning' },
      )
      if (!ok) return
    }
    startNewChat()
  }, [incognito, startNewChat, dialogs])

  const rename = React.useCallback(async (chatId: string) => {
    if (!creds) return
    const chat = useChatListStore.getState().findChat(chatId) ?? useMessageGraphStore.getState().currentChat
    const title = await dialogs.showPrompt('Chat title', {
      title: 'Rename chat',
      initialValue: chat?.title ?? '',
      maxLength: MAX_TITLE_LENGTH,
    })
    if (title === null) return
    try {
      await renameChat(chatId, title, creds)
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to rename the chat.', { type: 'error' })
    }
  }, [creds, dialogs])

  const remove = React.useCallback(async (chatId: string) => {
    const chat = useChatListStore.getState().findChat(chatId)
    const ok = await dialogs.showConfirm(
      `Delete "${chatDisplayTitle(chat)}"? Every branch of it is deleted. This cannot be undone.`,
      { title: 'Delete chat', confirmText: 'Delete', type: 'warning' },
    )
    if (!ok) return
    try {
      await deleteChat(chatId)
      if (useMessageGraphStore.getState().chatId === chatId) startNewChat()
    } catch (err) {
      dialogs.showAlert(err instanceof Error ? err.message : 'Failed to delete the chat.', { type: 'error' })
    }
  }, [dialogs, startNewChat])

  // End-to-end builds only (CHAT_E2E_BUILD=1): the __e2e* hooks the Playwright
  // suite uses to open a chat without a reload and to read the stores and the
  // search index. Other builds don't contain them: the env check is inline, so
  // the build replaces it with a constant and drops the code below.
  React.useEffect(() => {
    if (import.meta.env.PUBLIC_CHAT_E2E_BUILD !== '1') return
    const w = window as unknown as Record<string, unknown>
    w.__e2eOpenChatById = (chatId: string) => openChat(chatId)
    w.__e2eGetMessageGraphState = () => useMessageGraphStore.getState()
    w.__e2eGetChatListState = () => useChatListStore.getState()
    w.__e2eSearch = (query: string) => getLocalSearchIndex()?.search(query) ?? null
    return () => {
      delete w.__e2eOpenChatById
      delete w.__e2eGetMessageGraphState
      delete w.__e2eGetChatListState
      delete w.__e2eSearch
    }
  }, [openChat])

  const duplicate = React.useCallback(async (chatId: string) => {
    const copy = await messageOps.duplicateChat(chatId)
    if (copy) void openChat(copy.id)
  }, [openChat])

  /** Show a message of the open chat: its branch, scrolled into view (list view). */
  const showMessage = React.useCallback(async (messageId: string) => {
    usePreferencesStore.getState().set({ viewMode: 'list' })
    const shown = await messageOps.revealMessage(messageId)
    if (!shown) dialogs.showAlert('That message is no longer in this chat.', { type: 'warning' })
  }, [dialogs])

  const openSearchResult = React.useCallback(async (target: SearchTarget) => {
    const opened = await openChat(target.chatId)
    if (!opened) return
    if (target.messageId) await showMessage(target.messageId)
  }, [openChat, showMessage])

  const closeSidebarOnMobile = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) usePreferencesStore.getState().set({ sidebarOpen: false })
  }

  if (!creds) return null

  return (
    <div className="flex h-[100dvh] overflow-hidden">
      {sidebarOpen ? (
        <>
          <div
            className="fixed inset-0 z-30 bg-scrim md:hidden"
            aria-hidden="true"
            onClick={() => usePreferencesStore.getState().set({ sidebarOpen: false })}
          />
          <div className={cn('fixed inset-y-0 left-0 z-40 md:static md:z-auto')}>
            <ChatSidebar
              activeChatId={currentChat?.id ?? null}
              userLabel={user?.chutes_username ?? user?.chutes_user_id ?? ''}
              onNewChat={() => {
                startNewChat()
                closeSidebarOnMobile()
              }}
              onOpenChat={(id) => {
                void openChat(id)
                closeSidebarOnMobile()
              }}
              onRenameChat={(id) => void rename(id)}
              onDuplicateChat={(id) => void duplicate(id)}
              onDeleteChat={(id) => void remove(id)}
              onLoadMore={() => void loadChatListPage(creds, useChatListStore.getState().chats.length)}
              onSearch={() => {
                setSearchOpen(true)
                closeSidebarOnMobile()
              }}
              videoChats={videoChats}
              onSignOut={() => void leave()}
              onClose={() => usePreferencesStore.getState().set({ sidebarOpen: false })}
              onThemeChange={(theme) => {
                saveThemePreference(theme).catch(() => {
                  dialogs.showAlert("Couldn't save the theme to your settings.", { type: 'error' })
                })
              }}
            />
          </div>
        </>
      ) : null}
      <ChatInterface
        chat={currentChat}
        creds={creds}
        loading={openingChat}
        onCreateChat={createChatForFirstMessage}
        incognito={incognito}
        onToggleIncognito={() => void toggleIncognito()}
        incognitoLocked={creatingChat}
        onOpenChat={(id) => void openChat(id)}
        onRenameChat={(id) => void rename(id)}
        onDuplicateChat={(id) => void duplicate(id)}
        onDeleteChat={(id) => void remove(id)}
        onToggleSidebar={() => usePreferencesStore.getState().set({ sidebarOpen: !sidebarOpen })}
        billingError={billingError}
        onDismissBillingError={() => setBillingError(null)}
        webSearchAvailable={webSearchAvailable(user)}
      />
      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} onOpenResult={(target) => void openSearchResult(target)} />
    </div>
  )
}
