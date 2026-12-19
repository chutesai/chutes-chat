import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * The chat unit tests (`pnpm test` runs them after the site's): jsdom, the stores reset after every test
 * (vitest.setup.ts), and the `@/` alias of chat/src. The Worker's tests (chat/worker) and the release scripts' tests
 * (chat/scripts) choose the node environment themselves.
 */
export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    name: 'chat',
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./chat/vitest.setup.ts'],
    include: ['chat/src/**/*.test.ts', 'chat/src/**/*.test.tsx', 'chat/worker/**/*.test.ts', 'chat/scripts/**/*.test.ts'],
  },
})
