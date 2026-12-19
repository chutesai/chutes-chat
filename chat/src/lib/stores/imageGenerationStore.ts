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
