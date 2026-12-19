/// <reference types="astro/client" />

interface ImportMetaEnv {
  /** Test-mode sign-in and stubbed models (development and end-to-end builds only, astro.chat.config.mjs). */
  readonly PUBLIC_CHAT_TEST_MODE?: string
  /** '1' in end-to-end builds (the __e2e* window hooks). */
  readonly PUBLIC_CHAT_E2E_BUILD?: string
  /** This build's id (service-worker cache names). */
  readonly PUBLIC_CHAT_BUILD_ID?: string
  /** 'true' registers the service worker under `astro dev` too. */
  readonly PUBLIC_CHAT_ENABLE_SW?: string
  /**
   * '1' only in the Playwright harness's build (CHAT_E2E_BUILD=1 with CHAT_E2E_TEST_ATTEST=1): the E2E client accepts
   * the stub API's instances under a test root (lib/e2e/test-attest.ts). A real build refuses it
   * (astro.chat.config.mjs) and chat/scripts/check-e2e-bundle.mjs checks the output.
   */
  readonly PUBLIC_CHAT_E2E_TEST_ATTEST?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** A digest of the link preview image's bytes (astro.chat.config.mjs), in its address (lib/link-preview.ts). */
declare const __CHAT_PREVIEW_IMAGE_VERSION__: string
