#!/usr/bin/env node
// The chat release step: the asset manifest of a production build, signed and logged in the public Rekor log before the
// build is deployed.
//
//   node chat/scripts/release.mjs sign --key <private key PEM> --ledger <file> --out <new directory>
//   node chat/scripts/release.mjs sign --key <private key PEM> --dry --out <new directory>
//   node chat/scripts/release.mjs attach [chat/dist]
//
// sign, from a clean checkout of a commit on main, with the pinned node, pnpm and platform:
//   1. Builds the commit twice, each time in a new `git worktree` with `pnpm install --frozen-lockfile` and
//      `pnpm build:chat` without the variables the build reads (lib/build.mjs): <out>/tree, then a temporary one.
//      Nothing of the operator's checkout but the commit goes in (no node_modules, no ignored files). The published
//      files must pass chat/scripts/public-text-check.mjs (with the private names of .github/public-text-private.txt),
//      the two builds must be identical, and the manifest must name the commit with a clean tree.
//   1b. Publishes the source: commits the commit's snapshot (lib/snapshot.mjs: the files chat/release/source-files.txt
//      lists and chat/release/source.json naming the commit) on the public repository's main, in a clone, builds the
//      clone and requires the same build, byte for byte, then pushes the snapshot (a fast-forward of main; nothing when
//      main's head already is the snapshot, as after a run that stopped later). So the public repository holds the
//      source of every logged release, which verify-deployment.mjs --rebuild builds from.
//   2. Signs the manifest's bytes with the release key (ECDSA P-256, SHA-256), read from --key (an owner-only file),
//      which must be the key chat/release/chat-release.pub pins.
//   3. Logs a hashedrekord of the manifest's sha256, the signature and the public key in Rekor (rekor.sigstore.dev),
//      reads the entry back by UUID and by log index, and verifies the three answers under the pinned Rekor key.
//   4. Writes the entry's Sigstore bundle into <out>/tree/chat/dist (/.well-known/chutes-chat-manifest.sigstore.json),
//      so the Worker serves it beside the manifest, and appends one line to the --ledger file (the log of releases:
//      the commit, the manifest, the Rekor entry and the public source commit; <out>/rekor/public-source.json too).
//   Then deploy the commit: the CI production deploy (it builds the commit and runs `attach`), or from <out>/tree
//   with `wrangler versions upload` and `versions deploy` (chat/wrangler.production.jsonc; the Worker's code comes from
//   the same commit); and check the deployment with chat/scripts/verify-deployment.mjs. A run that stops before logging
//   removes its trees. A Rekor entry is public and permanent once logged, whether or not it is deployed (the upload's
//   answer is kept in <out>/rekor/post.json at once). Each run signs anew (ECDSA), so a second run of the same commit
//   logs a second entry for the same manifest.
//
// sign --dry does step 1 (a commit not on main is reported, not refused), 1b without the push (when the public
// repository cannot be cloned, on a new local repository instead) and 2, then logs in a local log with a throwaway key
// instead of Rekor (nothing leaves this machine), verifies it the same way, and requires its bundle to be refused under
// the pinned Rekor key. It writes no bundle and no ledger line.
//
// attach (no key; CI's production deploy runs it): requires the build's manifest to be the build's own and to be logged
// in Rekor under the release key (a sign run of the same commit: the builds are reproducible; entries of the same hash
// under other keys are ignored), and writes the earliest verified entry's bundle into the build. A build that was never
// logged is refused, so it is not deployed.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChat, commitOnMain, gitSource, run, toolchainProblems } from './lib/build.mjs';
import { BUNDLE_PATH, MANIFEST_PATH, REPOSITORY, buildManifest, compareBuilds, parseManifest, serializeManifest, sha256Hex } from './lib/manifest.mjs';
import { pinnedRekor, releaseKey } from './lib/release-keys.mjs';
import { PUBLIC_REPOSITORY, cloneSource, gitEnv, localSnapshot, planSnapshot, pushSnapshot, snapshotOnto } from './lib/snapshot.mjs';
import { checkCheckout } from './public-text-check.mjs';
import {
  LocalLog, bundleOf, canon, entryOfAnswer, fetchByIndex, fetchByUuid, findLogged, proposedEntry, sha256, signArtifact,
  upload, verifyArtifactSignature, verifyBundle, verifyEntry,
} from './lib/rekor.mjs';

const LEDGER_SCHEMA = 'chutes-chat-release/1';
/** The repository's private names for the public-text check, kept outside the published files. */
const PRIVATE_TEXT_PATTERNS = '.github/public-text-private.txt';

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (mode !== 'sign' && mode !== 'attach') throw new Error('usage: release.mjs sign --key K (--ledger L | --dry) --out D | release.mjs attach [dist]');
  const options = { mode, key: null, ledger: null, out: null, dry: false, dist: null };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = () => {
      if (i + 1 >= rest.length) throw new Error(`${arg} needs a value`);
      return rest[++i];
    };
    if (mode === 'attach' && !arg.startsWith('--') && options.dist === null) options.dist = arg;
    else if (mode === 'sign' && arg === '--key') options.key = value();
    else if (mode === 'sign' && arg === '--ledger') options.ledger = value();
    else if (mode === 'sign' && arg === '--out') options.out = value();
    else if (mode === 'sign' && arg === '--dry') options.dry = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (mode === 'sign') {
    if (!options.key) throw new Error('--key <private key PEM> is required');
    if (!options.out) throw new Error('--out <new directory> is required (the release tree and the log\'s answers)');
    if (!options.dry && !options.ledger) throw new Error('--ledger <file> is required (the log of releases)');
    if (options.dry && options.ledger) throw new Error('--dry writes no ledger line');
  }
  return options;
}

/** The release key's bytes from an owner-only file (never printed). */
function readPrivateKey(path) {
  checkKeyFile(path);
  return readFileSync(path);
}

function checkKeyFile(path) {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is readable by others (mode ${mode.toString(8)}); keep it owner-only`);
}

/**
 * Checks every answer of the log for one entry (the upload's, then by UUID and by index) and that they agree; returns
 * the bundle (from the answer by UUID) and that answer's summary (its UUID is the log's full entry id).
 */
export function verifyAnswers(answers, { manifestBytes, signature, release, log }) {
  const digest = sha256(manifestBytes);
  const summaries = answers.map(({ kind, answer }) => {
    const [uuid, entry] = entryOfAnswer(answer);
    return verifyEntry(uuid, entry, { artifactSha256: digest, signature, release, log, requireProof: kind !== 'post' });
  });
  const fixed = new Set(summaries.map((s) => `${s.uuid.slice(-64)} ${s.logIndex} ${s.integratedTime}`));
  if (fixed.size !== 1) throw new Error('the log answered different entries');
  const byUuid = entryOfAnswer(answers[1].answer)[1];
  const bundle = bundleOf(byUuid, digest, signature, release);
  verifyBundle(bundle, manifestBytes, { release, log });
  return { bundle, summary: summaries[1] };
}

/**
 * Steps 2-4 for a built `dist` whose manifest is `manifestBytes`: sign, log (or, `dry`, log locally), verify, then write
 * the bundle into `dist` and the ledger line. `release` is the pinned public key the private key must match; `log` the
 * Rekor log (the pinned public one outside tests).
 */
export async function signAndLog(dist, manifestBytes, manifest, { privateKeyPem, release, log, dry, ledger, outDir, publicSource = null, fetchImpl = fetch, out = console.log }) {
  const manifestSha = sha256Hex(manifestBytes);
  const signature = signArtifact(privateKeyPem, manifestBytes);
  verifyArtifactSignature(release, manifestBytes, signature);
  out(`SIGNED under the chat release key (spki sha256 ${sha256Hex(release.spki)})`);

  mkdirSync(outDir, { recursive: true });
  const save = (name, value) => writeFileSync(join(outDir, name), Buffer.isBuffer(value) ? value : `${canon(value)}\n`, { flag: 'wx' });
  const proposed = proposedEntry(sha256(manifestBytes), signature, release.pem);
  save('manifest.json', manifestBytes);
  save('entry.json', proposed);

  if (dry) {
    const local = new LocalLog();
    const n = local.add(proposed);
    const size = local.leaves.length;
    local.leaves.push(...[1, 2, 3].map(() => sha256(randomBytes(32))));
    const answers = [
      { kind: 'post', answer: local.answer(n, size) },
      { kind: 'get-uuid', answer: local.answer(n) },
      { kind: 'get-index', answer: local.answer(n) },
    ];
    for (const { kind, answer } of answers) save(`${kind}.json`, answer);
    const { bundle, summary } = verifyAnswers(answers, { manifestBytes, signature, release, log: local.log });
    save('bundle.local-log.json', bundle);
    let refused = false;
    try {
      verifyBundle(bundle, manifestBytes, { release, log });
    } catch {
      refused = true;
    }
    if (!refused) throw new Error('the local log\'s bundle verified under the Rekor key');
    out(`DRY logged in a local log only (index ${summary.logIndex}, uuid ${summary.uuid}); verified; its bundle is refused under the Rekor key`);
    out(`DRY nothing left this machine; no bundle in the build and no ledger line (${outDir})`);
    return { manifestSha, summary, bundle: null };
  }

  // The ledger must take the line before anything is logged, and the release's source must be public.
  appendFileSync(ledger, '');
  if (!publicSource) throw new Error('a release needs its public source commit');
  save('public-source.json', { ...publicSource, source_commit: manifest.commit });
  const [posted, already] = await upload(log, proposed, { fetchImpl });
  // Kept at once: the entry is in the public log from here on, whatever follows.
  save('post.json', posted);
  const [uuid, entry] = entryOfAnswer(posted);
  out(`REKOR accepted: index ${entry.logIndex}, uuid ${uuid} (answer in ${join(outDir, 'post.json')})`);
  const answers = [
    { kind: 'post', answer: posted },
    { kind: 'get-uuid', answer: await fetchByUuid(log, uuid, { fetchImpl }) },
    { kind: 'get-index', answer: await fetchByIndex(log, entry.logIndex, { fetchImpl }) },
  ];
  for (const { kind, answer } of answers.slice(1)) save(`${kind}.json`, answer);
  const { bundle, summary } = verifyAnswers(answers, { manifestBytes, signature, release, log });
  const bundleBytes = Buffer.from(`${canon(bundle)}\n`, 'utf8');
  save('bundle.json', bundleBytes);

  writeFileSync(join(dist, BUNDLE_PATH), bundleBytes, { flag: 'wx' });
  const line = {
    schema: LEDGER_SCHEMA,
    commit: manifest.commit,
    manifest_sha256: manifestSha,
    files: manifest.files.length,
    rekor: { url: log.url, log_index: summary.logIndex, uuid: summary.uuid, integrated_time: summary.integratedTime, log_id: summary.logId },
    bundle_sha256: sha256Hex(bundleBytes),
    release_key_spki_sha256: sha256Hex(release.spki),
    public_source: publicSource,
  };
  appendFileSync(ledger, `${JSON.stringify(line)}\n`);
  const when = new Date(summary.integratedTime * 1000).toISOString();
  out(`REKOR logged${already ? ' (this entry was already in the log)' : ''}: index ${summary.logIndex}, uuid ${summary.uuid}, ${when}`);
  out(`      https://search.sigstore.dev/?logIndex=${summary.logIndex}`);
  out(`BUNDLE ${join(dist, BUNDLE_PATH)}; ledger line appended to ${ledger}; answers in ${outDir}`);
  return { manifestSha, summary, bundle: bundleBytes };
}

/** A fresh worktree of `commit` at `dir`: install from the lockfile and build. Returns its chat/dist. */
function buildTree(root, commit, dir, { offline }) {
  run(root, 'git', ['worktree', 'add', '--quiet', '--detach', dir, commit]);
  run(dir, 'pnpm', ['install', '--frozen-lockfile', ...(offline ? ['--offline'] : [])], { quiet: true });
  buildChat(dir, { quiet: true });
  return join(dir, 'chat/dist');
}

async function sign(options, { root, out }) {
  // The key first: a run with a key that is not the release key must stop before it builds or publishes anything.
  const probe = randomBytes(32);
  const probeSignature = signArtifact(readPrivateKey(options.key), probe);
  try {
    verifyArtifactSignature(releaseKey(), probe, probeSignature);
  } catch (error) {
    throw new Error(`${options.key} is not the release key chat/release/chat-release.pub pins (${error.message})`);
  }
  const outDir = resolve(options.out);
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} is not empty`);
  if (!options.dry) appendFileSync(options.ledger, '');

  // 1. a clean checkout of a commit on main, the pinned toolchain, two identical builds in fresh trees
  const source = gitSource(root);
  if (!source.commit || !source.clean) throw new Error('release from a clean checkout of the commit (git status shows changes or untracked files)');
  if (source.snapshot) throw new Error(`release from a checkout of ${REPOSITORY}, not of a snapshot (${source.snapshot})`);
  let onMain;
  try {
    onMain = commitOnMain(root, source.commit, REPOSITORY);
  } catch (error) {
    if (!options.dry) throw error;
    out(`DRY note: main could not be fetched (${error.message}); a release would stop here`);
  }
  if (onMain === false) {
    if (!options.dry) throw new Error(`${source.commit} is not on ${REPOSITORY} main`);
    out(`DRY note: ${source.commit} is not on main; a release would stop here`);
  }
  const problems = toolchainProblems(root, { strict: true });
  if (problems.length) throw new Error(`the build would not be CI's: ${problems.join('; ')}`);
  mkdirSync(outDir, { recursive: true });
  const tree = join(outDir, 'tree');
  let released = false;
  try {
    out(`BUILD ${source.commit} in ${tree}`);
    const dist = buildTree(root, source.commit, tree, { offline: false });
    // The published files' text (chat/scripts/public-text-check.mjs, with the tree's TypeScript and the repository's
    // private names): a hit stops the release before anything is published or signed.
    const privateNames = join(tree, PRIVATE_TEXT_PATTERNS);
    const text = checkCheckout(tree, { extraPatterns: existsSync(privateNames) ? [privateNames] : [] });
    if (text.hits.length) {
      const first = text.hits[0];
      const problem = `${text.hits.length} public-text hits (first: ${first.path}:${first.line} [${first.rule}]); run node chat/scripts/public-text-check.mjs`;
      if (!options.dry) throw new Error(problem);
      out(`DRY note: ${problem}; a release would stop here`);
    } else out(`TEXT the published files pass the public-text check (${text.checked} files)`);
    const second = join(mkdtempSync(join(tmpdir(), 'chutes-chat-release-')), 'tree');
    try {
      out(`BUILD ${source.commit} again in ${second}`);
      const differences = compareBuilds(dist, buildTree(root, source.commit, second, { offline: true }));
      if (differences.length) throw new Error(`the two builds differ: ${differences.slice(0, 5).join('; ')}`);
    } finally {
      removeTree(root, second, resolve(second, '..'));
    }
    released = await signTree(options, { root, out, source, tree, dist, outDir });
  } finally {
    // A run that stopped before logging leaves no release tree behind; a logged one keeps it for the upload.
    if (!released) removeTree(root, tree);
  }
}

/**
 * Step 1b: the commit's snapshot on the public repository's main, built in a clone and required to give `dist` (the
 * release's build), then pushed (dry: not pushed; when the repository cannot be cloned, a new local repository instead).
 * Returns { repository, commit }: the public source commit.
 */
function publishSource(options, { root, out, commit, dist }) {
  const parent = mkdtempSync(join(tmpdir(), 'chutes-chat-source-'));
  const dir = join(parent, 'chutes-chat');
  // git never prompts: without credentials the clone or the push fails.
  const env = gitEnv(null);
  try {
    let head;
    try {
      head = cloneSource(dir, PUBLIC_REPOSITORY, { env });
    } catch (error) {
      if (!options.dry) throw error;
      out(`DRY note: ${PUBLIC_REPOSITORY} could not be cloned (${error.message}); a release would stop here. The snapshot goes into a new local repository`);
      rmSync(dir, { recursive: true, force: true });
    }
    const snapshot = head === undefined ? localSnapshot(root, commit, dir) : snapshotOnto(root, planSnapshot(root, commit), dir, head, { env });
    const where = snapshot.parent ? `on ${snapshot.parent}` : 'the first commit';
    out(`SOURCE ${snapshot.created ? 'new' : 'existing'} snapshot ${snapshot.commit} (${snapshot.plan.files.length + 1} files, ${where}); building it in ${dir}`);
    run(dir, 'pnpm', ['install', '--frozen-lockfile', '--offline'], { quiet: true });
    buildChat(dir, { quiet: true });
    const differences = compareBuilds(dist, join(dir, 'chat/dist'));
    if (differences.length) throw new Error(`the snapshot's build differs from the release's: ${differences.slice(0, 5).join('; ')}`);
    out(`SOURCE the snapshot builds to the release's chat/dist and manifest, byte for byte`);
    if (!snapshot.created) out(`SOURCE ${snapshot.commit} is ${PUBLIC_REPOSITORY} main already`);
    else if (options.dry) out(`DRY ${snapshot.commit} is not pushed`);
    else {
      pushSnapshot(dir, snapshot.commit, { env });
      out(`SOURCE pushed ${snapshot.commit} to ${PUBLIC_REPOSITORY} main`);
    }
    return { repository: PUBLIC_REPOSITORY, commit: snapshot.commit };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * Removes a worktree of this script's and then `directory` (the tree, or the temporary directory holding it), best
 * effort: a failure here must not hide the error that got us here.
 */
function removeTree(root, tree, directory = tree) {
  spawnSync('git', ['worktree', 'remove', '--force', tree], { cwd: root, stdio: 'ignore' });
  rmSync(directory, { recursive: true, force: true });
}

/** Steps 1b-4 for the release tree; true when the release was logged (the tree is kept for the upload). */
async function signTree(options, { root, out, source, tree, dist, outDir }) {
  if (existsSync(join(dist, BUNDLE_PATH))) throw new Error(`${BUNDLE_PATH} exists before signing`);
  const manifestBytes = readFileSync(join(dist, MANIFEST_PATH));
  const manifest = buildManifest(dist, gitSource(tree));
  if (!serializeManifest(manifest).equals(manifestBytes)) throw new Error('the written manifest is not the build\'s');
  if (manifest.commit !== source.commit || !manifest.worktree_clean) throw new Error('the manifest does not name this commit with a clean tree');
  out(`RELEASE ${manifest.commit}: manifest sha256 ${sha256Hex(manifestBytes)}, ${manifest.files.length} files; the two builds are identical`);

  // 1b. the public source
  const publicSource = publishSource(options, { root, out, commit: source.commit, dist });

  // 2-4. sign, log, verify, bundle and ledger
  await signAndLog(dist, manifestBytes, manifest, {
    privateKeyPem: readPrivateKey(options.key), release: releaseKey(), log: pinnedRekor(), dry: options.dry, ledger: options.ledger,
    outDir: join(outDir, 'rekor'), publicSource, out,
  });
  if (options.dry) {
    out('DRY the release tree is removed');
    return false;
  }
  out(`NEXT  deploy ${source.commit}: the CI dispatch with chat_production_worker (it rebuilds, and attach finds this entry),`);
  out(`      or from the release tree: cd ${tree} && pnpm exec wrangler versions upload --config chat/wrangler.production.jsonc --env-file /dev/null`);
  out('      and wrangler versions deploy <version>@100 (same config); then node chat/scripts/verify-deployment.mjs and');
  out(`      git worktree remove --force ${tree}`);
  return true;
}

/** attach: the bundle of the build's logged manifest, written into the build. */
export async function attach(dist, { root, release = releaseKey(), log = pinnedRekor(), fetchImpl = fetch, out = console.log }) {
  if (existsSync(join(dist, BUNDLE_PATH))) throw new Error(`${BUNDLE_PATH} is already in ${dist}`);
  const manifestBytes = readFileSync(join(dist, MANIFEST_PATH));
  const manifest = parseManifest(manifestBytes);
  if (root && !serializeManifest(buildManifest(dist, gitSource(root))).equals(manifestBytes)) throw new Error('the written manifest is not the build\'s');
  if (!manifest.commit || !manifest.worktree_clean) throw new Error('the build does not name a commit with a clean tree');
  const { found, refused } = await findLogged(log, manifestBytes, release, { fetchImpl });
  for (const line of refused) out(`REFUSED entry ${line}`);
  if (!found.length) throw new Error(`manifest ${sha256Hex(manifestBytes)} (${manifest.commit}) is not logged under the release key: run the release step for this commit first`);
  const first = found[0];
  const bundle = bundleOf(first.entry, sha256(manifestBytes), first.signature, release);
  verifyBundle(bundle, manifestBytes, { release, log });
  writeFileSync(join(dist, BUNDLE_PATH), `${canon(bundle)}\n`, { flag: 'wx' });
  out(`ATTACHED manifest ${sha256Hex(manifestBytes)} (${manifest.commit}): Rekor log index ${first.logIndex}, uuid ${first.uuid}${found.length > 1 ? ` (${found.length} entries; the earliest)` : ''}`);
}

export async function main(argv, { root = fileURLToPath(new URL('../..', import.meta.url)), out = console.log } = {}) {
  const options = parseArgs(argv);
  if (options.mode === 'attach') return attach(options.dist ?? join(root, 'chat/dist'), { root, out });
  return sign(options, { root, out });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(() => process.exit(0), (error) => {
    console.error(`release: ${error.message}`);
    process.exit(1);
  });
}
