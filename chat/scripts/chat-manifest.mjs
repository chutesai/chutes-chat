// Writes the chat build's asset manifest (lib/manifest.mjs) into the build, where the Worker serves it:
//
//   node chat/scripts/chat-manifest.mjs [chat/dist]          write <dist>/.well-known/chutes-chat-manifest.json
//   node chat/scripts/chat-manifest.mjs --check [chat/dist]  require the written one to be the build's
//
// `pnpm build:chat` runs it last, after the bundle check. It lists every file of the build (each file's path, size and
// sha256) and the commit the checkout is at (in a snapshot of a release, the commit its source record names:
// lib/build.mjs gitSource), with whether the working tree had changes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitSource } from './lib/build.mjs';
import { MANIFEST_PATH, buildManifest, serializeManifest, sha256Hex } from './lib/manifest.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const args = process.argv.slice(2);
const check = args[0] === '--check';
const dist = (check ? args[1] : args[0]) ?? join(root, 'chat/dist');
const target = join(dist, MANIFEST_PATH);

try {
  const manifest = buildManifest(dist, gitSource(root));
  const bytes = serializeManifest(manifest);
  if (check) {
    if (!bytes.equals(readFileSync(target))) throw new Error(`${target} is not the manifest of ${dist}`);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  const state = manifest.commit ? `${manifest.commit}${manifest.worktree_clean ? '' : ' (working tree with changes)'}` : 'no git commit';
  console.log(`chat-manifest: ${manifest.files.length} files, sha256 ${sha256Hex(bytes)}, ${state}${check ? ' (checked)' : ''}`);
} catch (error) {
  console.error(`chat-manifest: ${error.message}`);
  process.exit(1);
}
