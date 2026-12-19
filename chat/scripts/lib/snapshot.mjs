// The public source of the chat: PUBLIC_REPOSITORY holds one commit per release, a snapshot of the chutes-website commit
// it was built from. A snapshot is the files of that commit the chat build and its tests read, which
// chat/release/source-files.txt lists (SOURCE_FILES_PATH), unchanged, plus chat/release/source.json naming the commit
// (lib/build.mjs SOURCE_RECORD_PATH). lib/build.mjs gitSource reads that record, so a build of the snapshot names the
// chutes-website commit in its asset manifest and build id and is the commit's build, byte for byte.
//
// release.mjs sign commits each release's snapshot on the public repository's main, builds it and requires the
// release's build before it signs; check-reproducible.mjs (CI) builds every change's snapshot in a local repository;
// verify-deployment.mjs --rebuild builds a deployment's release from the public repository alone.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SOURCE_RECORD_PATH, parseSourceRecord, serializeSourceRecord } from './build.mjs';
import { REPOSITORY } from './manifest.mjs';

export const PUBLIC_REPOSITORY = 'https://github.com/chutesai/chutes-chat';
export const SOURCE_FILES_PATH = 'chat/release/source-files.txt';
/** The author and committer of every snapshot commit. */
export const SNAPSHOT_IDENTITY = 'cxmplex <44178664+cxmplex@users.noreply.github.com>';

/** A relative path of `/`-separated segments of [A-Za-z0-9._@+-], none of them `.` or `..`. */
const plainPath = (path) => path.split('/').every((segment) => /^[A-Za-z0-9._@+-]+$/.test(segment) && segment !== '.' && segment !== '..');
const FILE_MODES = new Set(['100644', '100755']);
const HEX40 = /^[0-9a-f]{40}$/;

const git = (cwd, args, { env, input } = {}) => {
  const result = spawnSync('git', args, { cwd, env, input, maxBuffer: 1 << 30 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd} (exit ${result.status ?? result.signal}): ${String(result.stderr).trim().split('\n').pop()}`);
  }
  return result.stdout;
};
const gitText = (cwd, args, options) => git(cwd, args, options).toString('utf8');

/**
 * The rules of the source file list, in order. A line is `path` (a file), `dir/` (every file under it), `!path` or
 * `!dir/` (leave out what an earlier line took in) or `source -> target` (a file at another path); `#` starts a comment
 * line. Paths are relative to the repository's root, without `.` or `..` segments.
 */
export function parseSourceFiles(text) {
  const rules = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = `${SOURCE_FILES_PATH}:${index + 1}`;
    let rule;
    if (line.startsWith('!')) rule = { kind: 'exclude', path: line.slice(1) };
    else if (line.includes(' -> ')) {
      const [source, path, ...rest] = line.split(' -> ');
      if (rest.length) throw new Error(`${at}: one -> per line`);
      rule = { kind: 'rename', source, path };
    } else rule = { kind: 'include', path: line };
    for (const path of [rule.path, rule.source].filter((p) => p !== undefined)) {
      const bare = path.endsWith('/') ? path.slice(0, -1) : path;
      if (!plainPath(bare)) throw new Error(`${at}: ${JSON.stringify(path)} is not a plain relative path`);
    }
    if (rule.kind === 'rename' && (rule.source.endsWith('/') || rule.path.endsWith('/'))) throw new Error(`${at}: a rename names two files`);
    rules.push({ ...rule, at });
  }
  return rules;
}

/** Every entry of `commit`'s tree, by path: { mode, type, object }. */
export function treeOf(cwd, commit) {
  const tree = new Map();
  for (const record of gitText(cwd, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, object] = record.slice(0, tab).split(' ');
    tree.set(record.slice(tab + 1), { mode, type, object });
  }
  return tree;
}

/**
 * The snapshot's files (without the source record): [{ path, source, mode, object }] sorted by path, from the rules and
 * the commit's tree. Every line must take in or leave out something, no path may be listed twice, and every file the
 * snapshot keeps must be a regular file of the commit.
 */
export function selectFiles(rules, tree) {
  if (tree.has(SOURCE_RECORD_PATH)) throw new Error(`${SOURCE_RECORD_PATH} is in the commit: a snapshot is made from a chutes-website commit`);
  const chosen = new Map();
  for (const rule of rules) {
    if (rule.kind === 'exclude') {
      const gone = rule.path.endsWith('/') ? [...chosen.keys()].filter((p) => p.startsWith(rule.path)) : [rule.path].filter((p) => chosen.has(p));
      if (!gone.length) throw new Error(`${rule.at}: !${rule.path} leaves out nothing`);
      for (const path of gone) chosen.delete(path);
      continue;
    }
    const sources = rule.kind === 'include' && rule.path.endsWith('/')
      ? [...tree.keys()].filter((p) => p.startsWith(rule.path))
      : [rule.kind === 'rename' ? rule.source : rule.path];
    if (!sources.length) throw new Error(`${rule.at}: no file under ${rule.path}`);
    for (const source of sources) {
      const entry = tree.get(source);
      if (!entry) throw new Error(`${rule.at}: ${source} is not in the commit`);
      const path = rule.kind === 'rename' ? rule.path : source;
      if (path === SOURCE_RECORD_PATH) throw new Error(`${rule.at}: ${SOURCE_RECORD_PATH} is the snapshot's own`);
      if (chosen.has(path)) throw new Error(`${rule.at}: ${path} is listed twice`);
      chosen.set(path, { path, source, mode: entry.mode, object: entry.object, type: entry.type, at: rule.at });
    }
  }
  const files = [...chosen.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { source, mode, type, at } of files) {
    if (!plainPath(source)) throw new Error(`${at}: ${JSON.stringify(source)} is not a plain path (the snapshot takes [A-Za-z0-9._@+-] names only)`);
    if (type !== 'blob' || !FILE_MODES.has(mode)) throw new Error(`${at}: ${source} is not a regular file (mode ${mode})`);
  }
  return files.map(({ path, source, mode, object }) => ({ path, source, mode, object }));
}

/** The snapshot of chutes-website `commit` (checked out or not at `root`): its files, record, time and message. */
export function planSnapshot(root, commit) {
  const full = gitText(root, ['rev-parse', '--verify', `${commit}^{commit}`]).trim();
  const rules = parseSourceFiles(gitText(root, ['cat-file', 'blob', `${full}:${SOURCE_FILES_PATH}`]));
  return {
    commit: full,
    files: selectFiles(rules, treeOf(root, full)),
    record: serializeSourceRecord(full),
    // The commit's own time, so a snapshot of the same commit on the same parent is the same commit.
    time: Number(gitText(root, ['show', '-s', '--format=%ct', full]).trim()),
    message: snapshotMessage(full),
  };
}

/** A snapshot commit's message: it names the chutes-website commit (verify-deployment.mjs searches by it). */
export function snapshotMessage(commit) {
  return `Chutes Chat at chutes-website ${commit}\n\nThe files of ${REPOSITORY} commit ${commit} that the chat build and its\ntests read (${SOURCE_FILES_PATH}), and ${SOURCE_RECORD_PATH} naming that commit.\n`;
}

/** Git's id of a blob with these bytes (SHA-1 object format). */
export const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** The blobs' bytes from the repository at `cwd`, by id. */
function readBlobs(cwd, objects) {
  const out = git(cwd, ['cat-file', '--batch'], { input: `${objects.join('\n')}\n` });
  const blobs = new Map();
  let at = 0;
  for (const object of objects) {
    const newline = out.indexOf(0x0a, at);
    const [name, type, size] = out.subarray(at, newline).toString('utf8').split(' ');
    if (name !== object || type !== 'blob') throw new Error(`git cat-file: ${object} is not a blob`);
    const start = newline + 1;
    blobs.set(object, out.subarray(start, start + Number(size)));
    at = start + Number(size) + 1;
  }
  return blobs;
}

/**
 * Writes `plan` as a commit into the repository at `repo` (git fast-import, from the blobs of the repository at `root`;
 * no working tree is involved), on top of `parent` when given, and checks the commit's tree is exactly the plan's files
 * and record. When `parent`'s tree is already the snapshot (a run that stopped after pushing it), the parent is the
 * snapshot. Returns { commit, created }.
 */
export function commitSnapshot(root, plan, repo, { parent = null, env } = {}) {
  const blobs = readBlobs(root, [...new Set(plan.files.map((file) => file.object))]);
  const when = `${plan.time} +0000`;
  const message = Buffer.from(plan.message, 'utf8');
  const parts = [Buffer.from(`commit refs/chutes-chat/snapshot\nauthor ${SNAPSHOT_IDENTITY} ${when}\ncommitter ${SNAPSHOT_IDENTITY} ${when}\ndata ${message.length}\n`), message, Buffer.from('\n')];
  if (parent) parts.push(Buffer.from(`from ${parent}\n`));
  parts.push(Buffer.from('deleteall\n'));
  const file = (mode, path, bytes) => parts.push(Buffer.from(`M ${mode} inline ${path}\ndata ${bytes.length}\n`), bytes, Buffer.from('\n'));
  for (const { mode, path, object } of plan.files) file(mode, path, blobs.get(object));
  file('100644', SOURCE_RECORD_PATH, plan.record);
  parts.push(Buffer.from('done\n'));
  git(repo, ['fast-import', '--quiet', '--done', '--force'], { input: Buffer.concat(parts), env });
  const commit = gitText(repo, ['rev-parse', '--verify', 'refs/chutes-chat/snapshot^{commit}'], { env }).trim();
  git(repo, ['update-ref', '-d', 'refs/chutes-chat/snapshot'], { env });

  const want = new Map(plan.files.map(({ path, mode, object }) => [path, `${mode} blob ${object}`]));
  want.set(SOURCE_RECORD_PATH, `100644 blob ${blobId(plan.record)}`);
  const got = treeOf(repo, commit);
  const wrong = [...new Set([...want.keys(), ...got.keys()])]
    .filter((path) => { const g = got.get(path); return !g || want.get(path) !== `${g.mode} ${g.type} ${g.object}`; });
  if (wrong.length) throw new Error(`the snapshot commit's tree is not the plan's: ${wrong.slice(0, 5).join(', ')}`);

  const tree = (c) => gitText(repo, ['rev-parse', '--verify', `${c}^{tree}`], { env }).trim();
  if (parent && tree(parent) === tree(commit)) return { commit: parent, created: false };
  return { commit, created: true };
}

/** A new repository at `dir` with `commit`'s snapshot as its only commit, checked out (CI's second build). */
export function localSnapshot(root, commit, dir) {
  const plan = planSnapshot(root, commit);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet']);
  const snapshot = commitSnapshot(root, plan, dir);
  git(dir, ['checkout', '--quiet', '--detach', snapshot.commit]);
  return { plan, parent: null, ...snapshot };
}

/**
 * The environment for git with GitHub: the caller's, never prompting, and with `token` (when set) sent to github.com
 * only, as the password of HTTP basic authentication (how GitHub takes a token over git's HTTPS), after any
 * configuration the caller's environment already gives git.
 */
export function gitEnv(token, env = process.env) {
  const out = { ...env, GIT_TERMINAL_PROMPT: '0' };
  if (token) {
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
    Object.assign(out, {
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: 'http.https://github.com/.extraheader',
      [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    });
  }
  return out;
}

/**
 * Whether `commit` (in the repository at `dir`) is a snapshot: it holds a source record and is the last commit that
 * wrote it. A commit made on top of a snapshot is not (lib/build.mjs gitSource gives its build no commit).
 */
export function isSnapshot(dir, commit, { env } = {}) {
  const last = spawnSync('git', ['log', '-1', '--format=%H', commit, '--', SOURCE_RECORD_PATH], { cwd: dir, env, encoding: 'utf8' });
  if (last.status !== 0 || last.stdout.trim() !== commit) return false;
  parseSourceRecord(git(dir, ['cat-file', 'blob', `${commit}:${SOURCE_RECORD_PATH}`], { env }));
  return true;
}

/** Clones `remote` at `dir` without a checkout; returns its main's head, or null for a repository without one. */
export function cloneSource(dir, remote, { env } = {}) {
  git(dirname(dir), ['clone', '--quiet', '--no-checkout', remote, dir], { env });
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], { cwd: dir, env, encoding: 'utf8' }).stdout.trim() || null;
}

/**
 * `plan`'s snapshot on top of `parent` (main's head, which must be a snapshot, or null) in the clone at `dir`, checked
 * out: the parent itself when its tree is already the snapshot, else a new commit (to push with pushSnapshot). Returns
 * { plan, parent, commit, created }.
 */
export function snapshotOnto(root, plan, dir, parent, { env } = {}) {
  if (parent && !isSnapshot(dir, parent, { env })) throw new Error(`main's head ${parent} is not a snapshot: the public repository holds snapshots only`);
  const snapshot = commitSnapshot(root, plan, dir, { parent, env });
  git(dir, ['checkout', '--quiet', '--detach', snapshot.commit], { env });
  return { plan, parent, ...snapshot };
}

/** `commit`'s snapshot on top of `remote`'s main, in a clone at `dir` (cloneSource, then snapshotOnto). */
export function remoteSnapshot(root, commit, dir, remote, { env } = {}) {
  const plan = planSnapshot(root, commit);
  return snapshotOnto(root, plan, dir, cloneSource(dir, remote, { env }), { env });
}

/** Pushes a snapshot commit to the clone's origin main: a fast-forward, or nothing. */
export function pushSnapshot(dir, commit, { env } = {}) {
  git(dir, ['push', '--quiet', 'origin', `${commit}:refs/heads/main`], { env });
}

/**
 * The snapshot of chutes-website `commit` among the history of `ref` in the repository at `dir` (its commit, or null):
 * the commits that changed the source record and whose message names `commit`, newest first, confirmed by the record.
 */
export function findSnapshot(dir, ref, commit, { env } = {}) {
  if (!HEX40.test(commit ?? '')) throw new Error(`${JSON.stringify(commit)} is not a 40-hex commit`);
  const log = gitText(dir, ['log', '--format=%H %s', ref, '--', SOURCE_RECORD_PATH], { env });
  for (const line of log.split('\n')) {
    const [candidate, ...subject] = line.split(' ');
    if (!candidate || !subject.join(' ').includes(commit)) continue;
    const record = parseSourceRecord(git(dir, ['cat-file', 'blob', `${candidate}:${SOURCE_RECORD_PATH}`], { env }));
    if (record.commit === commit) return candidate;
  }
  return null;
}
