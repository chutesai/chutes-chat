#!/usr/bin/env node
// Checks that the chat build is reproducible from the chat's public source: a second clean build of the same commit,
// from its snapshot (lib/snapshot.mjs: the files chat/release/source-files.txt lists) at another path, gives the same
// chat/dist byte for byte (and so the same asset manifest); and that the snapshot's own tests and type check pass.
//
//   pnpm build:chat && node chat/scripts/check-reproducible.mjs
//
// The first build is the checkout's chat/dist (from a clean working tree). The second is the commit's snapshot, the
// only commit of a new repository in a temporary directory: `pnpm install --frozen-lockfile --offline` (the store the
// first install filled) and `pnpm build:chat` without the variables the build reads (lib/build.mjs); then
// `pnpm test:chat` and `pnpm check:chat` there. CI runs this on every change, so a change whose snapshot would not build
// the same, or would miss a file its tests or types need, fails before it reaches a release. The release step
// builds the same way (twice from the commit, then from its snapshot on the public repository), and the public form of
// the check is `verify-deployment.mjs --rebuild`.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChat, gitSource, run } from './lib/build.mjs';
import { MANIFEST_PATH, compareBuilds, distFiles, sha256Hex } from './lib/manifest.mjs';
import { localSnapshot } from './lib/snapshot.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

function main() {
  const source = gitSource(root);
  if (!source.commit || !source.clean) throw new Error('run it on a clean checkout (git status shows changes): the second build is of HEAD');
  if (source.snapshot) throw new Error('run it on a chutes-website checkout: this is a snapshot already');
  const firstDist = join(root, 'chat/dist');
  const firstManifest = readFileSync(join(firstDist, MANIFEST_PATH));
  if (!firstManifest.includes(`"commit": "${source.commit}"`)) throw new Error('chat/dist was not built from HEAD: run pnpm build:chat first');

  const parent = mkdtempSync(join(tmpdir(), 'chutes-chat-repro-'));
  const second = join(parent, 'chutes-chat');
  try {
    const snapshot = localSnapshot(root, source.commit, second);
    console.log(`check-reproducible: the snapshot of ${source.commit} (${snapshot.plan.files.length + 1} files) is ${snapshot.commit} in ${second}`);
    run(second, 'pnpm', ['install', '--frozen-lockfile', '--offline'], { quiet: true });
    buildChat(second, { quiet: true });
    const differences = compareBuilds(firstDist, join(second, 'chat/dist'));
    const secondManifest = readFileSync(join(second, 'chat/dist', MANIFEST_PATH));
    console.log(`check-reproducible: first build  ${root} manifest sha256 ${sha256Hex(firstManifest)}`);
    console.log(`check-reproducible: second build ${second} (the snapshot) manifest sha256 ${sha256Hex(secondManifest)}`);
    if (differences.length) {
      for (const line of differences) console.error(`check-reproducible: ${line}`);
      throw new Error(`the two builds of ${source.commit} differ in ${differences.length} file(s)`);
    }
    console.log(`check-reproducible: the two builds of ${source.commit} are identical (${distFiles(firstDist).length} files and the manifest)`);
    // Not quiet: astro check reports type errors on stdout.
    run(second, 'pnpm', ['test:chat']);
    run(second, 'pnpm', ['check:chat']);
    console.log('check-reproducible: the snapshot passes pnpm test:chat and pnpm check:chat');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(`check-reproducible: ${error.message}`);
    process.exit(1);
  }
}
