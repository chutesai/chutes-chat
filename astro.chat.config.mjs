import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { loadEnv } from 'vite';
import { gitSource } from './chat/scripts/lib/build.mjs';

// chat.chutes.ai (chat/): Chutes Chat, its own pages, public files, output and Worker (chat/worker), React islands
// (one root, chat/src/app/root.tsx) and Tailwind 4. The browser calls /api, which the Worker (or this dev server)
// sends to the site API.

const root = fileURLToPath(new URL('.', import.meta.url));
const building = process.argv.includes('build');
const env = { ...loadEnv('production', root, ''), ...process.env };

// A real build never ships the test-mode sign-in or the test-mode header. Only the Playwright harness
// (CHAT_E2E_BUILD=1) may, and only it gets the __e2e* window hooks.
const e2eBuild = env.CHAT_E2E_BUILD === '1';
if (building && env.PUBLIC_CHAT_TEST_MODE && !e2eBuild) {
  throw new Error(
    'Refusing to build: PUBLIC_CHAT_TEST_MODE is set (test-mode sign-in and stubbed models). ' +
      'Unset it (check .env files) for a real build, or set CHAT_E2E_BUILD=1 for an end-to-end test build.',
  );
}
process.env.PUBLIC_CHAT_E2E_BUILD = e2eBuild ? '1' : '';
// The E2E client's test root (chat/src/lib/e2e/test-attest.ts: the stub API's instances verify under it) exists only in
// the Playwright build; every other build compiles it out, and chat/scripts/check-e2e-bundle.mjs checks a real build.
if (building && env.PUBLIC_CHAT_E2E_TEST_ATTEST && !e2eBuild) {
  throw new Error('Refusing to build: PUBLIC_CHAT_E2E_TEST_ATTEST is set outside an end-to-end test build (CHAT_E2E_BUILD=1).');
}
process.env.PUBLIC_CHAT_E2E_TEST_ATTEST = e2eBuild ? '1' : '';

/**
 * A build id for the service worker's cache names (public/sw.js purges every cache of another build): BUILD_ID when
 * set, else the git commit plus a digest of uncommitted changes, else a timestamp. "dev" under `astro dev`. The commit
 * is the build's source commit (chat/scripts/lib/build.mjs gitSource): in a snapshot of a release, the commit its
 * source record names, so the snapshot's build is the release's.
 */
function buildId() {
  if (process.env.PUBLIC_CHAT_BUILD_ID) return process.env.PUBLIC_CHAT_BUILD_ID;
  if (process.env.BUILD_ID) return process.env.BUILD_ID.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'build';
  if (!building) return 'dev';
  const { commit } = gitSource(root);
  if (!commit) return `b${Date.now().toString(36)}`;
  const sha = commit.slice(0, 12);
  const diff = execFileSync('git', ['diff', 'HEAD', '--', 'chat'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return diff ? `${sha}-${createHash('sha256').update(diff).digest('hex').slice(0, 8)}` : sha;
}
process.env.PUBLIC_CHAT_BUILD_ID = buildId();

/**
 * The origin the pages name as their own in their link previews and canonical links (lib/link-preview.ts):
 * chat.chutes.ai, or CHAT_PUBLIC_ORIGIN for another deployment (the development Worker's build sets its staging host).
 * Release builds drop every CHAT_ variable (chat/scripts/lib/build.mjs buildEnv), so a logged build always names
 * chat.chutes.ai.
 */
function publicOrigin(value) {
  if (!value) return 'https://chat.chutes.ai';
  let url;
  try { url = new URL(value); } catch { url = null; }
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !local) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`CHAT_PUBLIC_ORIGIN must be an https origin (or http://localhost), without a path: ${JSON.stringify(value)}`);
  }
  return url.origin;
}

// The link preview image's version: a digest of its bytes, in its address (lib/link-preview.ts).
const previewImageVersion = createHash('sha256')
  .update(readFileSync(fileURLToPath(new URL('./chat/public/og/chutes-chat.png', import.meta.url))))
  .digest('hex')
  .slice(0, 12);

// The local backend `pnpm dev:chat` proxies /api to (the site API's usual local address).
const devBackend = env.CHAT_DEV_BACKEND || 'http://127.0.0.1:8000';

export default defineConfig({
  output: 'static',
  site: publicOrigin(env.CHAT_PUBLIC_ORIGIN),
  srcDir: './chat/src',
  publicDir: './chat/public',
  // The e2e harness builds into chat/e2e/.dist (chat/e2e/e2e-frontend.sh), so chat/dist is always a real build.
  outDir: env.CHAT_OUT_DIR || './chat/dist',
  devToolbar: { enabled: false },
  // Pages are never stored (the Worker sends no-store with each page's nonce), so a prefetch could never be reused.
  prefetch: false,
  // `pnpm dev:chat` listens on the port the chat OAuth app's local redirect URI names
  // (http://localhost:4323/api/auth/oauth/callback).
  server: { port: 4323, host: '127.0.0.1' },
  integrations: [
    react({
      // Only the app's own code goes through the React Compiler (nothing depends on it): @astrojs/react replaces
      // plugin-react's default exclude (node_modules) with its own.
      exclude: [/[\\/]node_modules[\\/]/],
      babel: { plugins: [['babel-plugin-react-compiler', {}]] },
    }),
  ],
  vite: {
    // Kept apart from the other sites' prebundles (chutes.ai, vms.chutes.ai); Astro's checker uses production mode.
    cacheDir: process.env.NODE_ENV === 'production' ? 'node_modules/.vite-chat-production' : 'node_modules/.vite-chat-development',
    plugins: [tailwindcss()],
    define: { __CHAT_PREVIEW_IMAGE_VERSION__: JSON.stringify(previewImageVersion) },
    resolve: { alias: { '@': fileURLToPath(new URL('./chat/src', import.meta.url)) } },
    // The Argon2 and pdf.js workers are module workers (`new Worker(url, {type: 'module'})`).
    worker: { format: 'es' },
    // No asset becomes a data: URL (KaTeX's smallest font would): the CSP allows fonts and images from 'self' only.
    build: { assetsInlineLimit: 0 },
    server: {
      proxy: {
        '/api': { target: devBackend, changeOrigin: true },
      },
    },
  },
});
