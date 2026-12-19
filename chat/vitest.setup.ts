import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'

/**
 * Vitest setup (chat): browser-API polyfills jsdom lacks, plus a global afterEach
 * that clears storage and resets zustand stores. Stores are module-level
 * singletons and would otherwise leak state between tests in the same
 * worker.
 */

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollTo', {
    value: function () {},
    writable: true,
    configurable: true,
  })
}

if (typeof window !== 'undefined' && !window.URL.createObjectURL) {
  let blobCounter = 0
  window.URL.createObjectURL = ((_blob: Blob) => `blob:test-${++blobCounter}`) as typeof URL.createObjectURL
  window.URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
}

afterEach(async () => {
  if (typeof localStorage !== 'undefined') {
    try { localStorage.clear() } catch { /* jsdom in some envs */ }
  }
  if (typeof sessionStorage !== 'undefined') {
    try { sessionStorage.clear() } catch { /* jsdom in some envs */ }
  }
  // Reset zustand stores via dynamic import so tests that don't touch them
  // don't pay the import cost. Add every new store here.
  const resets: Array<() => Promise<void>> = [
    async () => (await import('@/lib/auth')).auth._resetForTests(),
    async () => (await import('@/lib/stores/chatListStore')).useChatListStore.getState().reset(),
    async () => (await import('@/lib/stores/messageGraphStore')).useMessageGraphStore.getState().reset(),
    async () => (await import('@/lib/stores/preferencesStore')).usePreferencesStore.getState().reset(),
    async () => (await import('@/lib/stores/userSettingsStore')).useUserSettingsStore.getState().reset(),
    async () => (await import('@/lib/stores/chutesBalanceStore')).useChutesBalanceStore.getState().reset(),
    async () => (await import('@/lib/stores/messageSelectionStore')).useMessageSelectionStore.getState().exit(),
    async () => (await import('@/lib/stores/composerAttachmentsStore')).useComposerAttachmentsStore.getState().reset(),
    async () => (await import('@/lib/stores/imageGenerationStore')).useImageGenerationStore.getState().reset(),
    async () => (await import('@/lib/search/search-controller')).useSearchStatusStore.getState().reset(),
  ]
  for (const reset of resets) {
    try { await reset() } catch { /* store mocked away in this test file */ }
  }
})
