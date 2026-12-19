// A chat build that only depends on the commit: the helpers chat-manifest.mjs, check-reproducible.mjs, release.mjs and
// verify-deployment.mjs (--rebuild) share.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY } from './manifest.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * In a snapshot of a release (the public source repository, lib/snapshot.mjs): the chutes-website commit its files are
 * from. Never in chutes-website itself.
 */
export const SOURCE_RECORD_PATH = 'chat/release/source.json';
export const SOURCE_SCHEMA = 'chutes-chat-source/1';
const COMMIT = /^[0-9a-f]{40}$/;

/** The source record of a snapshot of chutes-website `commit`: two-space JSON, one trailing newline. */
export function serializeSourceRecord(commit) {
  if (!COMMIT.test(commit ?? '')) throw new Error(`${JSON.stringify(commit)} is not a 40-hex commit`);
  return Buffer.from(`${JSON.stringify({ schema: SOURCE_SCHEMA, repository: REPOSITORY, commit }, null, 2)}\n`, 'utf8');
}

/** Parses a source record's bytes; they must be exactly the serialization of what they say. */
export function parseSourceRecord(bytes) {
  let record;
  try {
    record = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new Error(`${SOURCE_RECORD_PATH} is not JSON`);
  }
  if (!record || typeof record !== 'object' || !COMMIT.test(record.commit ?? '') || !serializeSourceRecord(record.commit).equals(Buffer.from(bytes))) {
    throw new Error(`${SOURCE_RECORD_PATH} is not a ${SOURCE_SCHEMA} record of ${REPOSITORY}`);
  }
  return record;
}

/**
 * The commit `root` has checked out and whether its working tree is clean (no tracked change and no untracked file
 * outside .gitignore), or `{ commit: null, clean: false, snapshot: null }` outside a git checkout. In a snapshot of a
 * release, `commit` is the chutes-website commit its source record names and `snapshot` the commit checked out: the
 * build is that commit's build, and names it. A commit made on top of a snapshot (one that did not write the record)
 * is the build of no commit: `{ commit: null, clean: false, snapshot }`.
 */
export function gitSource(root) {
  let head, status;
  try {
    head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
    status = git(root, 'status', '--porcelain=v1', '--untracked-files=all');
  } catch {
    return { commit: null, clean: false, snapshot: null };
  }
  if (!git(root, 'ls-tree', '--full-tree', '--name-only', 'HEAD', '--', SOURCE_RECORD_PATH).trim()) {
    return { commit: head, clean: status === '', snapshot: null };
  }
  const record = execFileSync('git', ['cat-file', 'blob', `HEAD:${SOURCE_RECORD_PATH}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  const { commit } = parseSourceRecord(record);
  if (git(root, 'log', '-1', '--format=%H', 'HEAD', '--', SOURCE_RECORD_PATH).trim() !== head) return { commit: null, clean: false, snapshot: head };
  return { commit, clean: status === '', snapshot: head };
}

/**
 * The environment of a reproducible build: the caller's, without every variable the chat build reads as an input
 * (astro.chat.config.mjs: PUBLIC_* are compiled into the bundle, CHAT_* switch the build, BUILD_ID names it), and
 * without GitHub tokens (verify-deployment.mjs reads one; the install and the build never need it).
 */
export function buildEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('PUBLIC_') || key.startsWith('CHAT_') || key === 'BUILD_ID' || key === 'NODE_ENV') continue;
    if (key === 'GITHUB_TOKEN' || key === 'GH_TOKEN') continue;
    out[key] = value;
  }
  out.ASTRO_TELEMETRY_DISABLED = '1';
  return out;
}

/** The .env files Vite and the chat config would read at `root` (gitignored, so a clean tree can still have them). */
export function envFiles(root) {
  return readdirSync(root).filter((name) => name.startsWith('.env') && name !== '.env.example' && existsSync(join(root, name)));
}

/** The toolchain the repository pins: package.json's packageManager pnpm and .node-version's node. */
export function pinnedToolchain(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const pnpm = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? '')?.[1] ?? null;
  const node = readFileSync(join(root, '.node-version'), 'utf8').trim();
  return { node, pnpm };
}

/** The pnpm version on PATH, or null. */
export function pnpmVersion(root, env = process.env) {
  const result = spawnSync('pnpm', ['--version'], { cwd: root, env, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The platform CI builds on (ubuntu-24.04); the bundler and CSS tools are native binaries per platform. */
export const BUILD_PLATFORM = 'linux-x64';

/**
 * Problems that would make a build of `root` differ from CI's: another node or pnpm than the pinned ones, or .env files.
 * `strict` (a release) also requires the exact node version and CI's platform; otherwise the same node major version.
 */
export function toolchainProblems(root, { strict = false, env = process.env } = {}) {
  const pinned = pinnedToolchain(root);
  const problems = [];
  const node = process.versions.node;
  if (strict ? node !== pinned.node : node.split('.')[0] !== pinned.node.split('.')[0]) {
    problems.push(`node ${node} (the repository pins ${pinned.node})`);
  }
  const platform = `${process.platform}-${process.arch}`;
  if (strict && platform !== BUILD_PLATFORM) problems.push(`platform ${platform} (releases are built on ${BUILD_PLATFORM})`);
  const pnpm = pnpmVersion(root, env);
  if (pnpm !== pinned.pnpm) problems.push(`pnpm ${pnpm ?? 'not found'} (the repository pins ${pinned.pnpm})`);
  for (const name of envFiles(root)) problems.push(`${name} in ${root} (Vite reads it into the build)`);
  return problems;
}

/**
 * True when `commit` is on the public repository's main branch (fetched into FETCH_HEAD of the checkout at `root`, which
 * needs the commit's history).
 */
export function commitOnMain(root, commit, repository) {
  execFileSync('git', ['fetch', '--quiet', '--no-tags', repository, 'refs/heads/main'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  return spawnSync('git', ['merge-base', '--is-ancestor', commit, 'FETCH_HEAD'], { cwd: root, stdio: 'ignore' }).status === 0;
}

/** Runs a command in `root` with the build environment, its output passed through; throws on failure. */
export function run(root, command, args, { env = buildEnv(), quiet = false } = {}) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${root} (exit ${result.status ?? result.signal})`);
}

/** `pnpm build:chat` in `root` with the build environment (chat/dist, its bundle check and its manifest). */
export function buildChat(root, options = {}) {
  run(root, 'pnpm', ['build:chat'], options);
}
