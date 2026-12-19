// The chat build's asset manifest: every file of chat/dist the Worker serves, by path, size and sha256, with the commit
// it was built from. `pnpm build:chat` writes it into the build (chat/scripts/chat-manifest.mjs), so the Worker serves it
// with the files it describes, at MANIFEST_PATH. The release step (chat/scripts/release.mjs) signs it and logs it in
// Rekor; chat/scripts/verify-deployment.mjs checks a deployment against it.
//
// The manifest is a function of the build's bytes and the commit only (no times, no host, no toolchain), so a rebuild
// of the commit gives the same manifest, byte for byte.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MANIFEST_SCHEMA = 'chutes-chat-manifest/1';
export const MANIFEST_PATH = '/.well-known/chutes-chat-manifest.json';
/** The Sigstore bundle of the manifest's signature and Rekor entry, added by the release step (not in the manifest). */
export const BUNDLE_PATH = '/.well-known/chutes-chat-manifest.sigstore.json';
export const REPOSITORY = 'https://github.com/chutesai/chutes-website';
/** Files the asset server never serves (Workers Static Assets); a build must not contain them. */
const NOT_SERVED = new Set(['/.assetsignore', '/_headers', '/_redirects', '/_routes.json', '/_worker.js']);
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** True for a path the manifest may list: `/`-separated segments of [A-Za-z0-9._-], none `.` or `..`. */
export function isServedPath(path) {
  return typeof path === 'string' && path.startsWith('/') && path.slice(1).split('/').every((segment) => SEGMENT.test(segment));
}

/**
 * The files of `dist` (paths from its root, with a leading `/`), sorted, without the manifest and its bundle. Refuses
 * symlinks, files the asset server would not serve, and names outside isServedPath.
 */
export function distFiles(dist) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const path = `${prefix}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`${path} is a symlink; the build must contain regular files only`);
      if (stat.isDirectory()) { walk(full, path); continue; }
      if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
      if (path === MANIFEST_PATH || path === BUNDLE_PATH) continue;
      if (NOT_SERVED.has(path)) throw new Error(`${path} would change how the asset server answers; the chat build must not contain it`);
      if (!isServedPath(path)) throw new Error(`${path}: a file name outside [A-Za-z0-9._-]`);
      out.push({ path, full });
    }
  };
  walk(dist, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The manifest object of `dist`. `source` is `{ commit, clean }` (lib/build.mjs gitSource): the commit checked out and
 * whether the working tree had no changes (a release requires both).
 */
export function buildManifest(dist, source) {
  const files = distFiles(dist).map(({ path, full }) => {
    const bytes = readFileSync(full);
    if (path.endsWith('.html') && /<(?:script|link)\b[^<>]*\snonce=/i.test(bytes.toString('latin1'))) {
      // The Worker adds each request's nonce to the page's scripts; verify-deployment.mjs removes exactly that
      // attribute, which only works when the build itself has none.
      throw new Error(`${path} already has a nonce attribute`);
    }
    return { path, size: bytes.length, sha256: sha256Hex(bytes) };
  });
  return {
    schema: MANIFEST_SCHEMA,
    repository: REPOSITORY,
    commit: source.commit,
    worktree_clean: source.clean,
    files,
  };
}

/** The manifest's bytes: two-space JSON in the fixed key order of buildManifest, one trailing newline. */
export function serializeManifest(manifest) {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

/** Parses and checks a served manifest's bytes; it must be exactly the serialization of what it says. */
export function parseManifest(bytes) {
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new Error('the manifest is not JSON');
  }
  const problem = (what) => { throw new Error(`manifest: ${what}`); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) problem('not an object');
  const keys = Object.keys(manifest).join(',');
  if (keys !== 'schema,repository,commit,worktree_clean,files') problem(`unexpected members (${keys})`);
  if (manifest.schema !== MANIFEST_SCHEMA) problem(`schema is not ${MANIFEST_SCHEMA}`);
  if (manifest.repository !== REPOSITORY) problem(`repository is not ${REPOSITORY}`);
  if (manifest.commit !== null && !COMMIT.test(manifest.commit)) problem('commit is not a 40-hex commit');
  if (typeof manifest.worktree_clean !== 'boolean') problem('worktree_clean is not a boolean');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) problem('no files');
  let previous = '';
  for (const file of manifest.files) {
    if (!file || Object.keys(file).join(',') !== 'path,size,sha256') problem('a file entry has unexpected members');
    if (!isServedPath(file.path) || file.path === MANIFEST_PATH || file.path === BUNDLE_PATH) problem(`bad path ${JSON.stringify(file.path)}`);
    if (!(file.path > previous)) problem('files are not sorted and distinct');
    if (!Number.isSafeInteger(file.size) || file.size < 0) problem(`bad size for ${file.path}`);
    if (!HEX64.test(file.sha256)) problem(`bad sha256 for ${file.path}`);
    previous = file.path;
  }
  if (!serializeManifest(manifest).equals(Buffer.from(bytes))) problem('not in its canonical form');
  return manifest;
}

/**
 * The URL path the asset server answers a file at without a redirect (Workers Static Assets, html_handling
 * "auto-trailing-slash"): `/x/index.html` at `/x/`, `/x.html` at `/x`, anything else at its own path.
 */
export function servedUrlPath(path) {
  if (path.endsWith('/index.html')) return path.slice(0, -'index.html'.length);
  if (path.endsWith('.html')) return path.slice(0, -'.html'.length);
  return path;
}

const NONCE = /^[A-Za-z0-9+/]{22}==$/;

/** The nonce of a page's CSP (`script-src 'nonce-…'`): exactly one, else null. */
export function cspNonce(csp) {
  const nonces = [...(csp ?? '').matchAll(/'nonce-([^']*)'/g)].map((match) => match[1]);
  return nonces.length === 1 ? nonces[0] : null;
}

/**
 * Comments, raw-text elements (their start tag, text and end tag) and link start tags of a page, in order. Only the
 * start tags of real `<script>` elements and `<link rel="modulepreload">` are rewritten; text inside a script, style,
 * textarea or title, or a comment, is never touched.
 */
const PAGE_TOKENS = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b([^<>]*)>([\s\S]*?)(<\/\1\s*>)|<link\b[^<>]*>/gi;
const MODULE_PRELOAD = /\srel="modulepreload"(?=[\s>])/i;

/**
 * A served page as built: the chat Worker's only change to a page's bytes, for a request without cookies, is
 * ` nonce="<this request's nonce>"` appended to every `<script>` and `<link rel="modulepreload">` start tag
 * (chat/worker/index.ts pageHandlers; its theme handlers leave a page built as the "system" theme as it is). Removes
 * exactly that attribute, only where the Worker puts it (last in those start tags), so nothing else of the served page
 * is discounted; and refuses a page where one of those tags lacks it (a script the page's CSP would block).
 */
export function pageAsBuilt(body, nonce) {
  if (!NONCE.test(nonce ?? '')) throw new Error(`the page CSP's nonce ${JSON.stringify(nonce)} is not 16 base64 bytes`);
  const text = Buffer.from(body).toString('latin1');
  const attribute = ` nonce="${nonce}"`;
  const strip = (start) => {
    if (!start.endsWith(`${attribute}>`)) throw new Error(`${start.slice(0, 80)} does not carry this request's nonce`);
    return `${start.slice(0, -attribute.length - 1)}>`;
  };
  const restored = text.replace(PAGE_TOKENS, (token, rawName, attributes, content, end) => {
    if (token.startsWith('<!--')) return token;
    if (rawName === undefined) return MODULE_PRELOAD.test(token) ? strip(token) : token;
    const start = `<${token.slice(1, 1 + rawName.length)}${attributes}>`;
    return `${rawName.toLowerCase() === 'script' ? strip(start) : start}${content}${end}`;
  });
  return Buffer.from(restored, 'latin1');
}

/** Differences between two builds: paths only in one, and paths whose bytes differ (the manifest included). */
export function compareBuilds(a, b) {
  const list = (dist) => new Map([...distFiles(dist), { path: MANIFEST_PATH, full: join(dist, MANIFEST_PATH) }].map((f) => [f.path, f.full]));
  const first = list(a), second = list(b);
  const differences = [];
  for (const [path, full] of first) {
    if (!second.has(path)) differences.push(`${path}: only in the first build`);
    else if (!readFileSync(full).equals(readFileSync(second.get(path)))) differences.push(`${path}: differs`);
  }
  for (const path of second.keys()) if (!first.has(path)) differences.push(`${path}: only in the second build`);
  return differences;
}
