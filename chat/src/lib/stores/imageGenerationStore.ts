import { create } from 'zustand'
import type { MessageAttachment } from '@/lib/message-payload'

/**
 * The last image-mode failure in the open chat: shown above the composer
 * with Retry (the same model; the app never switches models silently).
 */
export interface ImageGenerationFailure {
  chatId: string
  /** The stored user message the image belongs under. */
  parentId: string
  model: string
  prompt: string
  inputs: MessageAttachment[]
  message: string
  /** A video run: its choices (Retry repeats them). */
  video?: VideoChoice
  /** A video job that may still finish: Retry waits for it instead of starting another. */
  jobId?: string
  /** A finished video that couldn't be stored: offered as a download, straight from the job. */
  download?: { url: string; name: string }
  /** Not a failure: something to know about a video ("it was finished anyway"). No retry unless `action` names one. */
  info?: boolean
  /** The button's words; "Retry" when unset. */
  action?: string
  /** A video run's request id: Retry sends it again, so the same request never starts a second job. */
  requestId?: string
}

export interface VideoChoice {
  duration?: number
  resolution?: string
  aspect_ratio?: string
  sound?: boolean
}

interface ImageGenerationState {
  failure: ImageGenerationFailure | null
  setFailure: (failure: ImageGenerationFailure | null) => void
  reset: () => void
}

export const useImageGenerationStore = create<ImageGenerationState>((set) => ({
  failure: null,
  setFailure: (failure) => set({ failure }),
  reset: () => set({ failure: null }),
}))
