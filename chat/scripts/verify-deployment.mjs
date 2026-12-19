#!/usr/bin/env node
// Checks that chat.chutes.ai serves a logged, reproducible build of the chat's public source. Node 24, no dependencies:
//
//   node chat/scripts/verify-deployment.mjs [--origin https://chat.chutes.ai] [--rebuild] [--files-only]
//
//   1. Fetches the deployment's asset manifest (/.well-known/chutes-chat-manifest.json): every file of the build with
//      its sha256, and the commit it was built from.
//   2. Fetches every file the manifest lists and compares its sha256. Pages are compared as built: the Worker adds a
//      fresh nonce to each page's script and module preload tags, and exactly that attribute is removed first; a page
//      whose CSP has no nonce, or with such a tag without it, fails (lib/manifest.mjs pageAsBuilt).
//   3. Requires the public source repository's main branch to have the commit's snapshot (lib/snapshot.mjs): GitHub's
//      API lists the commits on main that changed chat/release/source.json, and the one whose message names the
//      manifest's commit must have a source record naming it. That the snapshot's files build to the manifest is
//      what --rebuild checks.
//   4. Finds the manifest's entry in the public Rekor log (the Sigstore bundle the deployment serves, then the log itself
//      by index; or Rekor's search by the manifest's sha256) and checks its signature under the chat release key and the
//      log's proofs under Rekor's key, both pinned in chat/release/.
//   5. With --rebuild: clones the public source repository (git), finds the commit's snapshot on main, builds it
//      (pnpm install, pnpm build:chat) and requires the same manifest, byte for byte: the one the build wrote, and the
//      one this script computes over the build's files (lib/manifest.mjs), so the snapshot's own manifest script is
//      not trusted.
//
// GITHUB_TOKEN, when set, is sent to GitHub only (its API, and git's HTTPS to github.com), for a higher rate limit. The
// install and the build never see it.
//
// --files-only does 1 and 2 (for example against the staging Worker, whose builds are not logged). --rekor-url reads
// the pinned log at another address (a mirror); --rekor-key replaces its key (tests only). Exit 0 when every check
// passed.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_PLATFORM, SOURCE_RECORD_PATH, buildChat, buildEnv, gitSource, parseSourceRecord, run, toolchainProblems } from './lib/build.mjs';
import {
  BUNDLE_PATH, MANIFEST_PATH, buildManifest, cspNonce, pageAsBuilt, parseManifest, serializeManifest, servedUrlPath, sha256Hex,
} from './lib/manifest.mjs';
import { pinnedRekor, releaseKey } from './lib/release-keys.mjs';
import { RekorError, fetchByIndex, findLogged, sha256, verifyBundle, verifyEntry } from './lib/rekor.mjs';
import { PUBLIC_REPOSITORY, findSnapshot, gitEnv } from './lib/snapshot.mjs';

const USER_AGENT = 'chutes-chat-verify/1';
const MAX_FILE = 32 << 20;
const GITHUB_API = `https://api.github.com/repos/${new URL(PUBLIC_REPOSITORY).pathname.slice(1)}`;
const HEX40 = /^[0-9a-f]{40}$/;
const PAGE_SIZE = 100;
/** At most this many pages of commits (10,000 releases): a longer answer is refused rather than followed forever. */
const MAX_PAGES = 100;
/** Pages the Worker serves as they are (chat/worker/index.ts OFFLINE_PAGES): no nonce, no rewrite. */
const STATIC_PAGES = new Set(['/offline.html']);

export function parseArgs(argv) {
  const options = { origin: 'https://chat.chutes.ai', rebuild: false, filesOnly: false, rekorUrl: undefined, rekorKey: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--origin') options.origin = value();
    else if (arg === '--rebuild') options.rebuild = true;
    else if (arg === '--files-only') options.filesOnly = true;
    else if (arg === '--rekor-url') options.rekorUrl = value();
    else if (arg === '--rekor-key') options.rekorKey = value();
    else throw new Error(`unknown argument ${arg}`);
  }
  const origin = new URL(options.origin);
  const local = origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.protocol !== 'https:' && !local) throw new Error('--origin must be https (or http://localhost for a local Worker)');
  if (origin.pathname !== '/' || origin.search || origin.hash) throw new Error('--origin is an origin, without a path');
  options.origin = origin.origin;
  if (options.filesOnly && options.rebuild) throw new Error('--files-only and --rebuild do not go together');
  return options;
}

/** GET without cookies or redirects, at most MAX_FILE bytes: { status, headers, bytes }. */
async function get(url, fetchImpl, headers = {}) {
  const response = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(60_000) });
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      // Leaving the loop cancels the stream.
      if (size > MAX_FILE) throw new Error(`${url}: more than ${MAX_FILE} bytes`);
      chunks.push(chunk);
    }
  }
  return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks) };
}

/**
 * The public source repository's commit on main that is chutes-website `commit`'s snapshot, or null: among the commits
 * on main that changed the source record (GitHub's commits API, newest first), the first whose message names `commit`
 * and whose source record (GitHub's contents API) names it. GITHUB_TOKEN, when set, is sent to GitHub's API only.
 */
export async function snapshotOnMain(commit, fetchImpl, token = process.env.GITHUB_TOKEN) {
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { status, bytes } = await get(`${GITHUB_API}/commits?sha=main&path=${SOURCE_RECORD_PATH}&per_page=${PAGE_SIZE}&page=${page}`, fetchImpl, headers);
    if (status !== 200) throw new Error(`GitHub's commits API answered HTTP ${status}`);
    const commits = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(commits)) throw new Error('GitHub\'s commits API did not answer a list');
    for (const item of commits) {
      const sha = item?.sha;
      if (typeof sha !== 'string' || !HEX40.test(sha) || !String(item.commit?.message ?? '').includes(commit)) continue;
      const record = await get(`${GITHUB_API}/contents/${SOURCE_RECORD_PATH}?ref=${sha}`, fetchImpl, { ...headers, accept: 'application/vnd.github.raw+json' });
      if (record.status !== 200) throw new Error(`GitHub's contents API answered HTTP ${record.status} for ${sha}`);
      if (parseSourceRecord(record.bytes).commit === commit) return sha;
    }
    if (commits.length < PAGE_SIZE) return null;
  }
  throw new Error(`GitHub's commits API answered more than ${MAX_PAGES} pages`);
}

/** Every file of the manifest as the deployment serves it: [{ path, url, problem | null }]. */
export async function checkFiles(origin, manifest, { fetchImpl = fetch, concurrency = 8 } = {}) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < manifest.files.length) {
      const file = manifest.files[next++];
      const url = `${origin}${servedUrlPath(file.path)}`;
      let problem = null;
      try {
        const { status, headers, bytes } = await get(url, fetchImpl);
        if (status !== 200) {
          problem = `HTTP ${status}`;
        } else {
          // A page is the Worker's rewrite with this response's nonce; every other file is as built. The Worker rewrites
          // an HTML answer except the offline page and the build's /_astro/ files (chat/worker/index.ts).
          const page = file.path.endsWith('.html') && !STATIC_PAGES.has(file.path) && !file.path.startsWith('/_astro/');
          const built = page ? pageAsBuilt(bytes, cspNonce(headers.get('content-security-policy'))) : bytes;
          if (built.length !== file.size || sha256Hex(built) !== file.sha256) {
            problem = `served ${built.length} bytes, sha256 ${sha256Hex(built)}; the manifest says ${file.size} bytes, ${file.sha256}`;
          }
        }
      } catch (error) {
        problem = error.message;
      }
      results.push({ path: file.path, url, problem });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, manifest.files.length) }, worker));
  return results.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * The manifest's Rekor entry: from the deployment's Sigstore bundle (verified, then the same entry fetched again from
 * the log by index), else from Rekor's search by the manifest's sha256. Returns verifyEntry's summary with `source`.
 */
export async function findLoggedRelease(origin, manifestBytes, { release, log, fetchImpl = fetch }) {
  const digest = sha256(manifestBytes);
  const options = { fetchImpl };
  const served = await get(`${origin}${BUNDLE_PATH}`, fetchImpl);
  if (served.status === 200) {
    let bundle;
    try {
      bundle = JSON.parse(served.bytes.toString('utf8'));
    } catch {
      throw new RekorError('the served bundle is not JSON');
    }
    const logged = verifyBundle(bundle, manifestBytes, { release, log });
    const [[uuid, entry]] = Object.entries(await fetchByIndex(log, logged.logIndex, options));
    const fresh = verifyEntry(uuid, entry, { artifactSha256: digest, signature: logged.signature, release, log });
    if (fresh.uuid.slice(-64) !== logged.uuid.slice(-64) || fresh.integratedTime !== logged.integratedTime) {
      throw new RekorError(`the log's entry ${logged.logIndex} is not the bundle's`);
    }
    return { ...fresh, source: 'bundle', bundleTreeSize: logged.treeSize };
  }
  if (served.status !== 404) throw new RekorError(`${BUNDLE_PATH}: HTTP ${served.status}`);
  const { found, refused } = await findLogged(log, manifestBytes, release, options);
  if (found.length) {
    const { entry: _entry, ...summary } = found[0];
    return { ...summary, source: 'search' };
  }
  throw new RekorError(refused.length ? `no entry verifies (${refused.join('; ')})` : 'the manifest is not in the log');
}

/**
 * Builds chutes-website `commit` from a fresh clone of the public source repository (its snapshot must be on main) and
 * returns the manifest bytes of the build: the ones it wrote, which must be the ones this script computes over its
 * files and source.
 */
export function rebuild(commit, { token = process.env.GITHUB_TOKEN } = {}) {
  if (!HEX40.test(commit)) throw new Error(`${JSON.stringify(commit)} is not a 40-hex commit`);
  const parent = mkdtempSync(join(tmpdir(), 'chutes-chat-rebuild-'));
  const dir = join(parent, 'chutes-chat');
  const env = gitEnv(token, buildEnv());
  run(parent, 'git', ['clone', '--quiet', '--filter=blob:none', '--no-checkout', '--single-branch', '--branch', 'main', PUBLIC_REPOSITORY, dir], { env });
  const snapshot = findSnapshot(dir, 'origin/main', commit, { env });
  if (!snapshot) throw new Error(`${PUBLIC_REPOSITORY} main has no snapshot of ${commit}`);
  console.log(`REBUILD ${commit} from ${PUBLIC_REPOSITORY} ${snapshot} in ${dir}`);
  run(dir, 'git', ['checkout', '--quiet', '--detach', snapshot], { env });
  const problems = toolchainProblems(dir, { env: buildEnv() });
  if (problems.length) throw new Error(`the rebuild would not use the repository's toolchain: ${problems.join('; ')}`);
  const platform = `${process.platform}-${process.arch}`;
  if (platform !== BUILD_PLATFORM) console.log(`NOTE releases are built on ${BUILD_PLATFORM}; a rebuild on ${platform} may differ through the native build tools`);
  const node = readFileSync(join(dir, '.node-version'), 'utf8').trim();
  if (process.versions.node !== node) console.log(`NOTE releases are built with node ${node}; this rebuild runs ${process.versions.node}, which may differ`);
  run(dir, 'pnpm', ['install', '--frozen-lockfile']);
  buildChat(dir);
  const dist = join(dir, 'chat/dist');
  const bytes = readFileSync(join(dist, MANIFEST_PATH));
  if (!serializeManifest(buildManifest(dist, gitSource(dir))).equals(bytes)) throw new Error(`the rebuild's written manifest is not its files' (${join(dist, MANIFEST_PATH)})`);
  return { dir, snapshot, bytes };
}

/** The check. `release` (tests only) replaces the pinned release key. Returns the exit code. */
export async function main(argv, { fetchImpl = fetch, out = console.log, release: testRelease } = {}) {
  const options = parseArgs(argv);
  const failures = [];
  const fail = (line) => { failures.push(line); out(`FAIL ${line}`); };

  const served = await get(`${options.origin}${MANIFEST_PATH}`, fetchImpl);
  if (served.status !== 200) throw new Error(`${options.origin}${MANIFEST_PATH}: HTTP ${served.status}`);
  const manifestBytes = served.bytes;
  const manifest = parseManifest(manifestBytes);
  const manifestSha = sha256Hex(manifestBytes);
  out(`MANIFEST ${options.origin}${MANIFEST_PATH}: sha256 ${manifestSha}, ${manifest.files.length} files, commit ${manifest.commit ?? 'none'}`);
  if (!manifest.commit || !manifest.worktree_clean) fail('the build does not name a commit with a clean working tree');

  const files = await checkFiles(options.origin, manifest, { fetchImpl });
  const wrong = files.filter((file) => file.problem);
  for (const file of wrong) fail(`${file.url} (${file.path}): ${file.problem}`);
  if (!wrong.length) out(`FILES all ${files.length} served files match the manifest`);

  if (options.filesOnly) {
    out('MAIN and REKOR not checked (--files-only)');
  } else {
    if (manifest.commit) {
      try {
        const snapshot = await snapshotOnMain(manifest.commit, fetchImpl);
        if (snapshot) out(`MAIN ${PUBLIC_REPOSITORY} main has the snapshot of ${manifest.commit}: ${snapshot}`);
        else fail(`${PUBLIC_REPOSITORY} main has no snapshot of ${manifest.commit}`);
      } catch (error) {
        fail(`main: ${error.message}`);
      }
    }
    const release = testRelease ?? releaseKey();
    const log = pinnedRekor({ keyPath: options.rekorKey, url: options.rekorUrl });
    if (options.rekorKey || options.rekorUrl) out(`NOTE the Rekor log is ${log.url} under ${options.rekorKey ?? 'the pinned key'}, not only the pinned public log`);
    try {
      const entry = await findLoggedRelease(options.origin, manifestBytes, { release, log, fetchImpl });
      const when = new Date(entry.integratedTime * 1000).toISOString();
      out(`REKOR the manifest is signed by the chat release key and logged at ${log.url}: log index ${entry.logIndex}, uuid ${entry.uuid}, ${when} (from the ${entry.source}; tree ${entry.treeSize})`);
      if (log.url === 'https://rekor.sigstore.dev') out(`      https://search.sigstore.dev/?logIndex=${entry.logIndex}`);
    } catch (error) {
      fail(`Rekor: ${error.message}`);
    }
  }

  if (options.rebuild && manifest.commit) {
    try {
      const { dir, snapshot, bytes } = rebuild(manifest.commit);
      if (bytes.equals(manifestBytes)) out(`REBUILD ${snapshot} (${manifest.commit}) gives the same manifest (sha256 ${manifestSha})`);
      else fail(`REBUILD ${snapshot} (${manifest.commit}) gives manifest sha256 ${sha256Hex(bytes)} (compare ${join(dir, 'chat/dist', MANIFEST_PATH)})`);
    } catch (error) {
      fail(`rebuild: ${error.message}`);
    }
  }

  if (failures.length) {
    out(`RESULT FAIL: ${failures.length} problem(s)`);
    return 1;
  }
  out(`RESULT PASS: ${options.origin} served this check the files of manifest ${manifestSha}${options.filesOnly ? '' : `, which is signed by the release key and in the Rekor log, and whose commit has a snapshot on ${PUBLIC_REPOSITORY} main`}${options.rebuild ? '; the snapshot rebuilds to it' : ''}.`);
  out('       It covers only what this check received: a server can answer a browser, or another visitor, differently.');
  if (!options.filesOnly) out('       Any logged release passes, including an earlier one; the log time above says which.');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`verify-deployment: ${error.message}`);
    process.exit(2);
  });
}
