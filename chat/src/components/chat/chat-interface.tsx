import React from 'react'
import {
  Copy,
  Gauge,
  GitFork,
  List,
  ListChecks,
  MoreVertical,
  Network,
  PanelLeft,
  Settings,
  Share2,
  Trash2,
  VenetianMask,
  Workflow,
} from 'lucide-react'
import type { SseErrorKind } from '@/lib/api'
import { autoTitleChat, deleteCachedSummary, editCachedSummary, generateChatTitle } from '@/lib/chat-actions'
import { useChatModelSettings } from '@/lib/hooks/useChatModelSettings'
import { INCOGNITO_DRAFT_KEY, isIncognitoChatId } from '@/lib/incognito'
import { chatDisplayTitle } from '@/lib/stores/chatListStore'
import { useIsStreaming, useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import * as messageOps from '@/lib/stores/messageOperations'
import { useMessageSelectionStore, useSelectionModeFor } from '@/lib/stores/messageSelectionStore'
import { usePreferencesStore, type ChatViewMode } from '@/lib/stores/preferencesStore'
import { savePlainUserSettings, useUserSettingsStore } from '@/lib/stores/userSettingsStore'
import type { Chat, Message } from '@/lib/types'
import type { MessageAttachment } from '@/lib/message-payload'
import { describeExtras } from '@/lib/message-payload'
import { imageInputBlockReason } from '@/lib/send-history'
import { addComposerFiles, useComposerAttachments } from '@/lib/stores/composerAttachmentsStore'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { getActivePath } from '@/lib/utils/messageGraph'
import { useDialogs } from '../dialogs'
import { IconButton, SmallButton, cn, menuItemClass, menuPanelClass } from '../ui'
import { ModelSelect } from '../ui/model-select'
import { ChatInputBar } from './chat-input-bar'
import { chatPrivacy, E2EStatusLine, e2eSessionOn } from './e2e-status'
import { ChatMessageList } from './chat-message-list'
import { ChatSettingsPanel } from './chat-settings-panel'
import { ShareDialog } from '../share/share-dialog'
import { ComposerModeSwitch, ImageModelPicker, imageModeBlockReason, ToolToggles, VideoOptions, videoChoice, videoModeBlockReason } from './composer-toolbar'
import { getFileUsage, getImageModels, getMediaModels, imageModelKey, mediaImageModel } from '@/lib/api'
import { MAX_VIDEO_BYTES } from '@/lib/file-upload'
import { describeMediaPrice, mayNotFit, MEDIA_TRUST_NOTE, videoBytes } from '@/lib/media-pricing'
import { MediaFailureNotice, MediaJobNotice } from './media-job-notice'
import { e2eImageModel } from '@/lib/e2e/models'
import { RESULT_HOURS } from '@/lib/pending-video-jobs'
import { useMediaJobStore } from '@/lib/stores/mediaJobStore'
import { useImageGenerationStore } from '@/lib/stores/imageGenerationStore'
import { BalanceBadge, BillingErrorBanner, ChutesBilledNotice } from './chutes-billing'
import { ContextDetailsModal } from './context-details-modal'
import { FlowView } from './flow-view'
import { MessageSelectionBar } from './message-selection-bar'
import { RerollHistoryModal } from './reroll-history-modal'
import { TreeView } from './tree-view'
import type { ConversationActions } from './types'

export interface ChatInterfaceProps {
  chat: Chat | null
  creds: EncryptionCredentials
  /** The chat is being opened (fetch + decrypt). */
  loading?: boolean
  /** Create a chat for the first message on the new-chat screen. */
  onCreateChat: () => Promise<Chat | null>
  onOpenChat: (chatId: string) => void
  onRenameChat: (chatId: string) => void
  onDuplicateChat: (chatId: string) => void
  onDeleteChat: (chatId: string) => void
  onToggleSidebar: () => void
  billingError: SseErrorKind | null
  onDismissBillingError: () => void
  /** Whether the backend offers web search: without it the composer has no search toggle. */
  webSearchAvailable?: boolean
  /** Incognito is on: the new chat (or the open one) is kept in this page's memory only. */
  incognito?: boolean
  /** Turn incognito on (a new incognito chat) or off (ending the open one). */
  onToggleIncognito?: () => void
  /** The switch waits (a stored chat is being created for the first message). */
  incognitoLocked?: boolean
}

const VIEW_MODES: Array<{ mode: ChatViewMode; label: string; icon: typeof List }> = [
  { mode: 'list', label: 'List view', icon: List },
  { mode: 'flow', label: 'Flow view', icon: Workflow },
  { mode: 'tree', label: 'Tree view', icon: Network },
]

const WIDTH_CLASS = { normal: 'max-w-3xl', wide: 'max-w-5xl', full: 'max-w-none' } as const

/**
 * The first user message and the first reply of a chat that just got its
 * first exchange (for the generated title). A compare send's reply is the
 * first result. Null when there is no reply (it failed).
 */
function firstExchange(chatId: string): { user: string; reply: string } | null {
  const s = useMessageGraphStore.getState()
  if (s.chatId !== chatId) return null
  const path = getActivePath(s.nodes, s.activeLeafId).map((id) => s.nodes.get(id)?.message).filter((m): m is Message => !!m)
  const user = path.find((m) => m.sender === 'user')
  if (!user) return null
  const reply = path.find((m) => m.sender === 'assistant')
  const replyText = reply ? reply.content : [...s.multiModel.results.values()][0]?.content
  if (reply === undefined && replyText === undefined) return null
  return { user: user.content || describeExtras(user) || '', reply: replyText ?? '' }
}

function formatTokens(n: number | null | undefined): string | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n)
}

/** The open chat (or the new-chat screen): header, the list/flow/tree view, composer and modals. */
export function ChatInterface({
  chat,
  creds,
  loading = false,
  onCreateChat,
  onOpenChat,
  onRenameChat,
  onDuplicateChat,
  onDeleteChat,
  onToggleSidebar,
  billingError,
  onDismissBillingError,
  webSearchAvailable = false,
  incognito: incognitoSwitch = false,
  onToggleIncognito,
  incognitoLocked = false,
}: ChatInterfaceProps) {
  const dialogs = useDialogs()
  const chatId = chat?.id ?? null
  const incognitoChat = isIncognitoChatId(chatId)
  // Incognito shows for the incognito chat, and for the new-chat screen with the switch on: never on a stored chat.
  const incognito = incognitoChat || (!chatId && incognitoSwitch)
  const viewMode = usePreferencesStore((s) => s.viewMode)
  const ui = usePreferencesStore((s) => s.chatUISettings)
  const availableModels = usePreferencesStore((s) => s.availableModels)
  const modelsLoaded = usePreferencesStore((s) => s.modelsLoaded)
  const selectedModel = usePreferencesStore((s) => s.selectedModel)
  const discardOriginalOnReroll = usePreferencesStore((s) => s.discardOriginalOnReroll)
  const stripReasoning = usePreferencesStore((s) => s.stripReasoningFromHistory)
  const trimStrategy = usePreferencesStore((s) => s.contextTrimStrategy)
  const favoriteModels = useUserSettingsStore((s) => s.favoriteModels)
  const isStreaming = useIsStreaming()
  const selectionMode = useSelectionModeFor(chatId)
  const contextStats = useMessageGraphStore((s) => s.context.contextStats) ?? chat?.last_context_stats ?? undefined
  const cachedSummary = useMessageGraphStore((s) => s.context.cachedSummary)
  const hasMessages = useMessageGraphStore((s) => s.nodes.size > 0)
  const modelSettings = useChatModelSettings(dialogs.showAlert)

  const [editingMessageId, setEditingMessageId] = React.useState<string | null>(null)
  const [historyMessageId, setHistoryMessageId] = React.useState<string | null>(null)
  const [contextOpen, setContextOpen] = React.useState(false)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [settingsTab, setSettingsTab] = React.useState<'ai' | 'instructions' | 'appearance' | undefined>(undefined)
  const [menuOpen, setMenuOpen] = React.useState(false)
  // The share dialog: `messageId` null shares the active branch to its latest message.
  const [shareTarget, setShareTarget] = React.useState<{ messageId: string | null } | null>(null)
  const [summarizing, setSummarizing] = React.useState(false)
  const [summarySaving, setSummarySaving] = React.useState(false)
  const [summaryDeleting, setSummaryDeleting] = React.useState(false)

  React.useEffect(() => {
    setEditingMessageId(null)
    setHistoryMessageId(null)
    setShareTarget(null)
  }, [chatId])

  const selectedModelInfo = availableModels.find((m) => m.id === selectedModel)
  // Incognito keeps one composer for its new-chat screen and its chat, and never writes it to this browser's storage.
  const draftKey = incognito ? INCOGNITO_DRAFT_KEY : chatId ?? 'new'
  const composerAttachments = useComposerAttachments(draftKey)
  const composerMode = usePreferencesStore((s) => s.composerMode)
  const chutesImageModels = usePreferencesStore((s) => s.imageModels)
  const imageModelsLoaded = usePreferencesStore((s) => s.imageModelsLoaded)
  const mediaModels = usePreferencesStore((s) => s.mediaModels)
  const mediaModelsLoaded = usePreferencesStore((s) => s.mediaModelsLoaded)
  const selectedVideoModelId = usePreferencesStore((s) => s.selectedVideoModel)
  const videoDuration = usePreferencesStore((s) => s.videoDuration)
  const videoResolution = usePreferencesStore((s) => s.videoResolution)
  const videoAspectRatio = usePreferencesStore((s) => s.videoAspectRatio)
  // Image mode lists the Chutes image models and, after them, the media image models the catalog lists.
  const imageModels = React.useMemo(
    () => [...chutesImageModels, ...mediaModels.filter((m) => m.kind === 'image').map(mediaImageModel)],
    [chutesImageModels, mediaModels],
  )
  const videoModels = React.useMemo(() => mediaModels.filter((m) => m.kind === 'video'), [mediaModels])
  const selectedVideoModel = videoModels.find((m) => m.id === selectedVideoModelId) ?? videoModels[0]
  const videoSelection = videoChoice(selectedVideoModel, { videoDuration, videoResolution, videoAspectRatio }, composerAttachments.length > 0)
  const selectedImageModelKey = usePreferencesStore((s) => s.selectedImageModel)
  const selectedImageModel = imageModels.find((m) => imageModelKey(m) === selectedImageModelKey)
  const imageMode = composerMode === 'image'
  const videoMode = composerMode === 'video' && videoModels.length > 0
  const imageFailure = useImageGenerationStore((s) => (s.failure && s.failure.chatId === chatId ? s.failure : null))
  const sendBlockedReason = videoMode
    ? videoModeBlockReason(selectedVideoModel, composerAttachments)
    : imageMode
      ? imageModeBlockReason({ modelsLoaded: imageModelsLoaded, models: imageModels, selected: selectedImageModel, attachments: composerAttachments })
      : imageInputBlockReason(selectedModelInfo ?? { id: selectedModel }, composerAttachments)

  // Videos are large: say it before one is made that may not fit in the account's storage.
  const [fileUsage, setFileUsage] = React.useState<{ used: number; limit: number } | null>(null)
  React.useEffect(() => {
    if (!videoMode || incognito || isStreaming) return
    let cancelled = false
    getFileUsage().then((usage) => { if (!cancelled) setFileUsage(usage) }).catch(() => {})
    return () => {
      cancelled = true
    }
  }, [videoMode, incognito, isStreaming])

  // Video jobs of this chat whose video isn't in it yet (a reload, a closed tab).
  React.useEffect(() => {
    if (chatId && !loading) void messageOps.resumeVideoJobs(chatId)
  }, [chatId, loading])

  // The media models, once per page (the server caches the catalog for 5 minutes). A failure lists none: video
  // mode stays hidden and image mode shows the Chutes image models only.
  React.useEffect(() => {
    if (mediaModelsLoaded) return
    let cancelled = false
    getMediaModels()
      .then(({ models }) => {
        if (!cancelled) usePreferencesStore.getState().set({ mediaModels: models, mediaModelsLoaded: true })
      })
      .catch(() => {
        if (!cancelled) usePreferencesStore.getState().set({ mediaModels: [], mediaModelsLoaded: true })
      })
    return () => {
      cancelled = true
    }
  }, [mediaModelsLoaded])
  // A remembered video mode with no video model listed goes back to Chat.
  React.useEffect(() => {
    if (composerMode === 'video' && mediaModelsLoaded && videoModels.length === 0) usePreferencesStore.getState().set({ composerMode: 'chat' })
  }, [composerMode, mediaModelsLoaded, videoModels.length])

  // Image mode: load the image models once (the server caches the allowlist
  // for 5 minutes). The chosen model is kept as long as it's still listed.
  React.useEffect(() => {
    if (!imageMode || imageModelsLoaded) return
    let cancelled = false
    getImageModels()
      .then(({ models, defaults }) => {
        if (cancelled) return
        const prefs = usePreferencesStore.getState()
        const mediaImages = prefs.mediaModels.filter((m) => m.kind === 'image').map(mediaImageModel)
        const keep = [...models, ...mediaImages].some((m) => imageModelKey(m) === prefs.selectedImageModel)
        const fallback = (defaults.generate ? models.find((m) => m.kind === 'generate' && m.id === defaults.generate) : undefined)
          ?? models.find((m) => m.kind === 'generate')
          ?? models[0]
        prefs.set({
          imageModels: models,
          imageModelsLoaded: true,
          selectedImageModel: keep ? prefs.selectedImageModel : (fallback ? imageModelKey(fallback) : null),
        })
      })
      .catch((err) => {
        if (cancelled) return
        usePreferencesStore.getState().set({ imageModels: [], imageModelsLoaded: true })
        dialogs.showAlert(err instanceof Error ? err.message : 'Failed to load the image models.', { type: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [imageMode, imageModelsLoaded, dialogs])
  const [dragging, setDragging] = React.useState(false)
  const dragDepth = React.useRef(0)
  const onAttachError = React.useCallback((message: string) => dialogs.showAlert(message, { type: 'warning' }), [dialogs])
  const dropHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return
      dragDepth.current += 1
      setDragging(true)
    },
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    },
    onDragLeave: () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragging(false)
    },
    onDrop: (e: React.DragEvent) => {
      const files = Array.from(e.dataTransfer?.files ?? [])
      dragDepth.current = 0
      setDragging(false)
      if (files.length === 0) return
      e.preventDefault()
      for (const message of addComposerFiles(draftKey, files, creds)) onAttachError(message)
    },
  }

  const actions = React.useMemo<ConversationActions>(() => ({
    onReroll: (id) => messageOps.rerollMessage(id, { discardOriginal: discardOriginalOnReroll }),
    onContinue: (id, mode) => messageOps.continueMessage(id, mode ?? 'api'),
    onDelete: (id) => messageOps.deleteMessage(id),
    onDeleteSiblings: (id, direction) => messageOps.deleteSiblings(id, direction),
    onSwitchBranch: (id) => messageOps.switchBranch(id),
    onViewHistory: (id) => setHistoryMessageId(id),
    // Forking and sharing store a copy, so an incognito chat has neither.
    onFork: incognitoChat ? undefined : async (id) => {
      const forked = await messageOps.forkAtMessage(id)
      if (forked) {
        dialogs.showAlert('Forked into a new chat.', { type: 'info' })
        onOpenChat(forked.id)
      }
    },
    onEdit: (id) => {
      usePreferencesStore.getState().set({ viewMode: 'list' })
      setEditingMessageId(id)
    },
    onShare: incognitoChat ? undefined : (id) => setShareTarget({ messageId: id }),
  }), [discardOriginalOnReroll, dialogs, onOpenChat, incognitoChat])

  const onSaveEdit = React.useCallback(async (id: string, content: string, mode: 'inplace' | 'branch' | 'branch-regenerate') => {
    const result = await messageOps.editMessage(id, content, mode !== 'inplace')
    if (!result) return false
    setEditingMessageId(null)
    if (mode === 'branch-regenerate') void messageOps.rerollMessage(result)
    return true
  }, [])

  const onSend = React.useCallback(async (content: string, attachments?: MessageAttachment[]) => {
    // A new turn while an edit is open would move the conversation out from
    // under the editor (and its leaf-only in-place save), so the send waits;
    // the composer keeps the text.
    if (editingMessageId) {
      dialogs.showAlert('Finish or cancel the current edit before sending a new message.', { type: 'warning' })
      return false
    }
    const prefs = usePreferencesStore.getState()
    const imageModelInfo = imageMode ? imageModels.find((m) => imageModelKey(m) === prefs.selectedImageModel) : undefined
    const videoModelInfo = videoMode ? selectedVideoModel : undefined
    const imageModel = imageModelInfo?.id ?? videoModelInfo?.id ?? null
    if ((imageMode || videoMode) && !imageModel) return false
    const promptMax = imageModelInfo?.prompt_max_length ?? videoModelInfo?.prompt_max_length
    if (promptMax && content.length > promptMax) {
      const name = imageModelInfo?.name || videoModelInfo?.name || imageModel
      dialogs.showAlert(`${name} takes prompts of up to ${promptMax} characters.`, { type: 'warning' })
      return false
    }
    const video = videoModelInfo
      ? Object.fromEntries(Object.entries(videoChoice(videoModelInfo, prefs, Boolean(attachments?.length))).filter(([, v]) => v !== undefined))
      : undefined
    let targetChat = chat
    if (!targetChat) {
      targetChat = await onCreateChat()
      if (!targetChat) return false
    }
    const firstMessage = useMessageGraphStore.getState().nodes.size === 0
    const target = targetChat
    let userMessageStored = false
    let release = (_sent: boolean) => {}
    const released = new Promise<boolean>((resolve) => { release = resolve })
    const onUserMessageCreated = () => {
      userMessageStored = true
      // A video takes minutes: the composer is free once its message is in the chat, here and in every other chat.
      if (video) release(true)
      const titleSource = content.trim() || describeExtras({ attachments }) || ''
      if (firstMessage) void autoTitleChat(target.id, titleSource, creds)
    }
    const run = async () => {
      const { sent } = imageModel
        ? await messageOps.generateImageMessage({
            prompt: content,
            model: imageModel,
            attachments,
            onUserMessageCreated,
            ...(video ? { video } : {}),
          })
        : await messageOps.composeSendMessage({ content, attachments, onUserMessageCreated })
      if (sent && firstMessage) {
        const exchange = firstExchange(target.id)
        if (exchange) void generateChatTitle(target.id, exchange.user, exchange.reply, creds)
      }
      // Once the message is in the chat the composer must not get it back,
      // even when the reply failed or the user moved to another chat meanwhile.
      return sent || userMessageStored
    }
    return Promise.race([run(), released])
  }, [chat, creds, onCreateChat, editingMessageId, dialogs, imageMode, videoMode, imageModels, selectedVideoModel])

  const changeModel = (target: string) => {
    if (target === selectedModel) return
    const params = modelSettings.inheritModelParams(target)
    modelSettings.setSelectedModel(target)
    modelSettings.saveModelSettingsToChat(modelSettings.buildCurrentModelSettings(target, params))
  }

  const toggleFavorite = (modelId: string, isFavorite: boolean) => {
    const next = isFavorite
      ? [...new Set([...favoriteModels, modelId])]
      : favoriteModels.filter((id) => id !== modelId)
    savePlainUserSettings({ favorite_models: next }).catch(() => {
      dialogs.showAlert("Couldn't save your favorite models.", { type: 'error' })
    })
  }

  const activeMessages = React.useMemo<Message[]>(() => {
    if (!contextOpen) return []
    const s = useMessageGraphStore.getState()
    return getActivePath(s.nodes, s.activeLeafId).map((id) => s.nodes.get(id)?.message).filter((m): m is Message => !!m)
  }, [contextOpen])

  const runSummarizeNow = async () => {
    setSummarizing(true)
    try {
      const result = await messageOps.summarizeNow()
      if (result.ok) {
        dialogs.showAlert(
          `Summarized ${result.summarizedCount} message${result.summarizedCount === 1 ? '' : 's'}.` +
            (result.unsummarizedCount > 0 ? ` ${result.unsummarizedCount} stay word for word.` : ''),
          { type: 'info' },
        )
      } else {
        dialogs.showAlert(result.error, { type: 'error' })
      }
    } finally {
      setSummarizing(false)
    }
  }

  const tokenLabel = (() => {
    const used = formatTokens(contextStats?.final_tokens)
    const limit = formatTokens(contextStats?.context_limit ?? contextStats?.model_context_limit)
    if (!used) return null
    return limit ? `${used} / ${limit}` : `${used} tokens`
  })()

  // What the next message goes to: the chat model, or in image and video mode the model picked there. Only what that one
  // does may be promised here.
  const e2eModel = videoMode
    ? false
    : imageMode
      ? e2eSessionOn() && Boolean(selectedImageModel && !selectedImageModel.media && e2eImageModel(selectedImageModel.id, selectedImageModel.kind))
      : chatPrivacy(selectedModel, selectedModelInfo) === 'e2e'
  const notE2EMedia = videoMode || (imageMode && Boolean(selectedImageModel?.media))
  const emptyState = incognito ? (
    <div className="w-full max-w-md" data-testid="incognito-empty-state">
      <p className="eyebrow inline-flex items-center gap-1.5" data-testid="chat-eyebrow">
        <VenetianMask className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
        {e2eModel ? 'Incognito chat · end-to-end encrypted' : 'Incognito chat'}
      </p>
      <h1 className="mt-3 text-[34px] font-medium leading-[1.1] tracking-[-0.03em] text-fg">How can I help?</h1>
      <p className="mt-4 text-[15px] leading-relaxed text-reading">
        {e2eModel ? 'Messages are encrypted in this browser to a verified TEE instance. ' : notE2EMedia ? 'This model is not end-to-end encrypted: its servers can read what you send. ' : null}
        This chat isn&apos;t saved: it ends when you reload, close this tab or start another chat, and can&apos;t be
        opened again.
      </p>
      <p className="mt-3 text-[15px] leading-relaxed text-reading">
        Each reply is billed to your Chutes balance at the model&apos;s price; billing keeps the model and token counts.
      </p>
      <div className="mt-6 border-t border-border pt-4">
        <SmallButton
          variant="secondary"
          onClick={() => { setSettingsTab('instructions'); setSettingsOpen(true) }}
        >
          Custom instructions
        </SmallButton>
      </div>
    </div>
  ) : (
    <div className="w-full max-w-md">
      <p className="eyebrow" data-testid="chat-eyebrow">{loading ? 'Decrypting' : e2eModel ? 'Chutes Chat · end-to-end encrypted' : 'Chutes Chat · encrypted storage'}</p>
      <h1 className="mt-3 text-[34px] font-medium leading-[1.1] tracking-[-0.03em] text-fg">{loading ? 'Opening chat…' : 'How can I help?'}</h1>
      {!loading ? (
        <>
          <p className="mt-4 text-[15px] leading-relaxed text-reading">
            {e2eModel
              ? 'Messages are encrypted in this browser to a verified TEE instance, and stored encrypted. '
              : notE2EMedia
                ? 'This model is not end-to-end encrypted: its servers can read what you send. Chats are encrypted in this browser before they are stored. '
                : 'Messages are encrypted in this browser before they are stored. '}
            Each reply is billed to your Chutes balance at the model&apos;s price.
          </p>
          <div className="mt-6 border-t border-border pt-4">
            <SmallButton
              variant="secondary"
              onClick={() => { setSettingsTab('instructions'); setSettingsOpen(true) }}
            >
              {chatId ? 'Custom instructions and system prompt' : 'Custom instructions'}
            </SmallButton>
          </div>
        </>
      ) : null}
    </div>
  )

  const body = !chatId || viewMode === 'list' || !hasMessages ? (
    <ChatMessageList
      chatId={chatId ?? 'new'}
      actions={actions}
      editingMessageId={editingMessageId}
      onStartEdit={setEditingMessageId}
      onCancelEdit={() => setEditingMessageId(null)}
      onSaveEdit={onSaveEdit}
      selectionMode={selectionMode}
      onStartSelection={chatId ? (id) => useMessageSelectionStore.getState().start(chatId, id) : undefined}
      onRetryContent={(id) => void messageOps.retryFailedNodeContent([id])}
      onContextEventClick={() => setContextOpen(true)}
      hideTrimNotices={ui.hide_trim_notices}
      expandReasoning={ui.expand_reasoning}
      actionsSide={ui.action_buttons_side}
      autoScroll={!ui.disable_auto_scroll}
      widthClassName={WIDTH_CLASS[ui.message_width] ?? WIDTH_CLASS.normal}
      emptyState={emptyState}
    />
  ) : viewMode === 'flow' ? (
    <FlowView chatId={chatId} {...actions} />
  ) : (
    <TreeView chatId={chatId} {...actions} />
  )

  return (
    <div className="relative flex min-w-0 flex-1 flex-col" data-testid="chat-main" {...dropHandlers}>
      {dragging ? (
        <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center border border-dashed border-fg bg-bg/90 text-sm text-fg" data-testid="drop-overlay">
          {incognito ? 'Drop files to attach them (kept in this tab only)' : 'Drop files to attach them (encrypted before upload)'}
        </div>
      ) : null}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
        <IconButton label="Toggle sidebar" onClick={onToggleSidebar}>
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
        {incognito ? (
          <span
            className="inline-flex shrink-0 items-center gap-1.5 bg-fg px-2 py-1 text-xs font-medium text-bg"
            title="This chat isn’t saved"
            data-testid="incognito-indicator"
          >
            <VenetianMask className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>Incognito<span className="hidden sm:inline"> chat</span></span>
          </span>
        ) : (
          <button
            type="button"
            disabled={!chatId}
            onClick={() => chatId && onRenameChat(chatId)}
            title={chatId ? 'Rename chat' : undefined}
            className="min-w-0 max-w-[16rem] truncate px-1.5 py-1 text-left text-sm font-medium text-fg hover:bg-surface disabled:hover:bg-transparent"
          >
            {chat ? chatDisplayTitle(chat) : 'New chat'}
          </button>
        )}
        <div className="mx-auto w-full max-w-lg min-w-0">
          <ModelSelect
            aria-label="Model"
            // In image and video mode another model runs, which carries its own label.
            showTee={!imageMode && !videoMode}
            value={selectedModel}
            onChange={changeModel}
            models={availableModels}
            favoriteModels={favoriteModels}
            onFavoriteToggle={toggleFavorite}
            disabled={isStreaming}
            placeholder={availableModels.length === 0 ? 'Loading models…' : 'Select a model'}
          />
        </div>
        <div className="hidden items-center sm:flex" role="group" aria-label="View">
          {VIEW_MODES.map(({ mode, label, icon: Icon }) => (
            <IconButton
              key={mode}
              label={label}
              aria-pressed={viewMode === mode}
              className={cn(
                'h-8 w-8 border-b-2 hover:bg-transparent',
                viewMode === mode ? 'border-fg text-fg' : 'border-transparent',
              )}
              onClick={() => usePreferencesStore.getState().set({ viewMode: mode })}
            >
              <Icon className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
          ))}
        </div>
        {chatId ? (
          <button
            type="button"
            onClick={() => setContextOpen(true)}
            title="Context and token stats"
            className="hidden h-8 items-center gap-1.5 px-2 font-mono text-[11px] tabular-nums text-muted hover:bg-surface hover:text-fg md:inline-flex"
            data-testid="context-stats-button"
          >
            <Gauge className="h-3.5 w-3.5" strokeWidth={1.75} />
            {tokenLabel ?? 'Context'}
          </button>
        ) : null}
        <div className="hidden lg:block"><BalanceBadge /></div>
        {onToggleIncognito && (!chatId || incognitoChat) ? (
          <IconButton
            label="Incognito chat"
            title={incognito ? 'End this incognito chat' : 'Start an incognito chat (not saved)'}
            aria-pressed={incognito}
            active={incognito}
            onClick={onToggleIncognito}
            disabled={loading || incognitoLocked}
            data-testid="incognito-toggle"
          >
            <VenetianMask className="h-4 w-4" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        <IconButton label="Chat settings" onClick={() => { setSettingsTab(undefined); setSettingsOpen(true) }}>
          <Settings className="h-4 w-4" strokeWidth={1.75} />
        </IconButton>
        {chatId ? (
          <div className="relative">
            <IconButton label="Chat actions" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
              <MoreVertical className="h-4 w-4" strokeWidth={1.75} />
            </IconButton>
            {menuOpen ? (
              <div role="menu" className={cn('absolute right-0 z-30 mt-1 w-56', menuPanelClass)} onMouseLeave={() => setMenuOpen(false)}>
                {[
                  { label: 'Context and summary', icon: Gauge, run: () => setContextOpen(true) },
                  { label: 'Select messages', icon: ListChecks, run: () => useMessageSelectionStore.getState().start(chatId) },
                  // An incognito chat is never copied, shared or listed: it ends with the incognito switch.
                  ...(incognitoChat ? [] : [
                    { label: 'Fork from the last message', icon: GitFork, run: () => {
                      const leaf = useMessageGraphStore.getState().activeLeafId
                      if (leaf) void actions.onFork?.(leaf)
                    } },
                    { label: 'Share…', icon: Share2, run: () => setShareTarget({ messageId: null }) },
                    { label: 'Duplicate chat', icon: Copy, run: () => onDuplicateChat(chatId) },
                    { label: 'Delete chat', icon: Trash2, run: () => onDeleteChat(chatId), danger: true },
                  ]),
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      item.run()
                    }}
                    className={cn(menuItemClass, item.danger ? 'text-danger' : 'text-fg')}
                  >
                    <item.icon className="h-4 w-4" strokeWidth={1.75} /> {item.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col">{body}</div>

      <footer className="pt-2">
        {selectionMode ? (
          <div className="mx-auto w-full max-w-3xl px-4 pb-4">
            <MessageSelectionBar onDelete={(ids) => messageOps.deleteMessages(ids)} />
          </div>
        ) : (
          <ChatInputBar
            draftKey={draftKey}
            onSend={onSend}
            creds={creds}
            sendBlockedReason={sendBlockedReason}
            onAttachError={onAttachError}
            attachMode={videoMode ? (selectedVideoModel?.first_frame ? 'images' : 'none') : imageMode ? 'images' : 'all'}
            attachLabel={videoMode ? 'Attach a picture to start the video from' : undefined}
            requireText={imageMode || videoMode}
            placeholder={videoMode
              ? (composerAttachments.length > 0 ? 'Describe what happens after this picture' : 'Describe the video to create')
              : imageMode
                ? (composerAttachments.length > 0 ? 'Describe how to change the attached image' : 'Describe the image to create')
                : 'Message'}
            footerNote={(
              <>
                {incognito ? (
                  <span className="font-medium text-fg" data-testid="incognito-note">
                    <VenetianMask className="mr-1 inline h-3 w-3 align-[-1px]" strokeWidth={1.75} aria-hidden="true" />
                    Incognito chat: not saved, gone when you leave or reload.{' '}
                  </span>
                ) : null}
                {videoMode ? (
                  <span data-testid="media-trust-note">
                    {MEDIA_TRUST_NOTE}{' '}
                    {(() => {
                      const price = describeMediaPrice(selectedVideoModel?.pricing, videoSelection)
                      return price ? <span data-testid="media-price">{price}. </span> : null
                    })()}
                    {incognito
                      ? `A finished video is charged to your Chutes balance, and the servers keep it for download for ${RESULT_HOURS} hours. If you leave or reload while it is being made, it is lost here and may still be charged.`
                      : `A finished video is charged to your Chutes balance. Your chat stores it encrypted; the servers also keep it for download for ${RESULT_HOURS} hours.`}
                    {videoBytes(videoSelection) > MAX_VIDEO_BYTES ? (
                      <span className="block" data-testid="size-note">
                        A video this long can be larger than the {MAX_VIDEO_BYTES / (1024 * 1024)} MB {incognito ? 'Chat can take' : 'a chat stores'}. You then get it as a download.
                      </span>
                    ) : null}
                    {!incognito && mayNotFit(fileUsage, videoSelection) ? (
                      <span className="block font-medium text-warning" data-testid="storage-note">
                        Your file storage is nearly full, so this video may not fit. Delete files in the library first, or download the video when it is done.
                      </span>
                    ) : null}
                  </span>
                ) : imageMode && selectedImageModel?.media ? (
                  <span data-testid="media-trust-note">
                    {MEDIA_TRUST_NOTE}{' '}
                    {(() => {
                      const price = describeMediaPrice(selectedImageModel.media_pricing)
                      return price ? <span data-testid="media-price">{price}. </span> : null
                    })()}
                    {incognito ? 'Images are billed to your Chutes balance.' : 'Images are billed to your Chutes balance and stored encrypted.'}
                  </span>
                ) : imageMode
                  ? (e2eSessionOn()
                      ? (incognito
                          ? 'Images are made end-to-end encrypted by the image model you pick and billed to your Chutes balance.'
                          : 'Images are made end-to-end encrypted by the image model you pick, billed to your Chutes balance, and stored encrypted.')
                      : (incognito
                          ? 'Images are made by the image model you pick and billed to your Chutes balance.'
                          : 'Images are made by the image model you pick, billed to your Chutes balance, and stored encrypted.'))
                  : <E2EStatusLine model={selectedModel} info={selectedModelInfo} incognito={incognito} />}
              </>
            )}
            toolbar={(
              <>
                <ComposerModeSwitch disabled={isStreaming} videoAvailable={videoModels.length > 0} />
                {videoMode ? (
                  <VideoOptions models={videoModels} disabled={isStreaming} picture={composerAttachments.length > 0} />
                ) : imageMode ? (
                  <ImageModelPicker
                    models={imageModels}
                    value={selectedImageModelKey}
                    disabled={isStreaming || !imageModelsLoaded}
                    onChange={(id) => usePreferencesStore.getState().set({ selectedImageModel: id })}
                  />
                ) : (
                  <ToolToggles model={selectedModelInfo} disabled={isStreaming} webSearchAvailable={webSearchAvailable} />
                )}
              </>
            )}
            onStop={() => {
              // A running video asks first: it may be finished and charged all the same.
              const video = Object.values(useMediaJobStore.getState().jobs).find((job) => job.chatId === chatId && !job.stopping)
              if (video) useMediaJobStore.getState().update(video.runId, { asking: true })
              else messageOps.stopGeneration(true)
            }}
            isStreaming={isStreaming}
            disabled={loading || !modelsLoaded || (imageMode && !imageModelsLoaded) || (composerMode === 'video' && !mediaModelsLoaded)}
            disabledReason={loading ? 'Opening chat…' : imageMode && modelsLoaded ? 'Loading image models…' : 'Loading models…'}
            enterToSend={ui.enter_to_send}
            notice={
              <>
                {billingError ? (
                  <div className="mb-2"><BillingErrorBanner kind={billingError} onDismiss={onDismissBillingError} /></div>
                ) : null}
                <MediaJobNotice chatId={chatId} modelName={(id) => videoModels.find((m) => m.id === id)?.name || id} />
                {imageFailure ? (
                  <MediaFailureNotice
                    failure={imageFailure}
                    modelName={[...videoModels, ...imageModels].find((m) => m.id === imageFailure.model)?.name || imageFailure.model}
                    disabled={isStreaming}
                  />
                ) : null}
                {/* One billing message at a time: a refused send's banner says what the balance notice would. */}
                {imageMode || videoMode || billingError ? null : (
                  <ChutesBilledNotice model={selectedModelInfo} busy={isStreaming} contextTokens={contextStats?.final_tokens ?? undefined} />
                )}
              </>
            }
          />
        )}
      </footer>

      {historyMessageId ? (
        <RerollHistoryModal
          messageId={historyMessageId}
          isOpen
          onClose={() => setHistoryMessageId(null)}
          onError={(message) => dialogs.showAlert(message, { type: 'error' })}
        />
      ) : null}
      {chatId ? (
        <ContextDetailsModal
          isOpen={contextOpen}
          mode="composition"
          onClose={() => setContextOpen(false)}
          messages={activeMessages}
          stripReasoningFromHistory={stripReasoning}
          contextStats={contextStats}
          cachedSummary={cachedSummary}
          canDeleteSummary={Boolean(cachedSummary)}
          isDeletingSummary={summaryDeleting}
          onDeleteSummary={async () => {
            setSummaryDeleting(true)
            try {
              await deleteCachedSummary(chatId)
            } catch {
              dialogs.showAlert('Failed to delete the summary.', { type: 'error' })
            } finally {
              setSummaryDeleting(false)
            }
          }}
          onEditSummary={async (text) => {
            setSummarySaving(true)
            try {
              const ok = await editCachedSummary(chatId, text)
              if (!ok) dialogs.showAlert('Failed to save the summary.', { type: 'error' })
              return ok
            } finally {
              setSummarySaving(false)
            }
          }}
          isSavingSummary={summarySaving}
          // Without E2E inference, Summarize now runs on the server from the stored chat, which an incognito one isn't.
          onSummarizeNow={incognitoChat && !e2eSessionOn() ? undefined : () => void runSummarizeNow()}
          isSummarizingNow={summarizing}
          summarizeStrategyActive={trimStrategy === 'summarize'}
        />
      ) : null}
      <ChatSettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} creds={creds} initialTab={settingsTab} />
      {chatId && shareTarget ? (
        <ShareDialog
          open
          onClose={() => setShareTarget(null)}
          chatId={chatId}
          messageId={shareTarget.messageId}
          creds={creds}
        />
      ) : null}
    </div>
  )
}
