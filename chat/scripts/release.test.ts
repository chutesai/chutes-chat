// @vitest-environment node
// The chat release scripts: the asset manifest, the Rekor entry checks, the public source snapshots, the release step and
// the deployment check.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUNDLE_PATH, MANIFEST_PATH, buildManifest, distFiles, isServedPath, pageAsBuilt, parseManifest, serializeManifest,
  servedUrlPath, sha256Hex,
} from './lib/manifest.mjs';
import { REKOR_LOG_ID, pinnedRekor, releaseKey } from './lib/release-keys.mjs';
import {
  LocalLog, bundleOf, canon, entryOfAnswer, findLogged, leafHash, p256PublicKey, proposedEntry, rootFromInclusionProof, sha256,
  signArtifact, upload, verifyBundle, verifyEntry,
} from './lib/rekor.mjs';
import { SOURCE_RECORD_PATH, buildEnv, gitSource, parseSourceRecord, serializeSourceRecord } from './lib/build.mjs';
import {
  PUBLIC_REPOSITORY, SNAPSHOT_IDENTITY, blobId, findSnapshot, gitEnv, localSnapshot, parseSourceFiles, planSnapshot,
  pushSnapshot, remoteSnapshot, selectFiles, snapshotMessage, treeOf,
} from './lib/snapshot.mjs';
import { attach, parseArgs, signAndLog } from './release.mjs';
import { main as verifyDeployment, snapshotOnMain } from './verify-deployment.mjs';

const COMMIT = 'a'.repeat(40);
const SNAPSHOT = 'b'.repeat(40);
const NONCE = 'q83vEjRWeJq83vEjRWeJqw==';
const PUBLIC_SOURCE = { repository: PUBLIC_REPOSITORY, commit: SNAPSHOT };

const temps: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `chat-release-test-${name}-`));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PAGE = '<!doctype html><html lang="en"><head><script>(function(){})()</script>'
  + '<link rel="modulepreload" href="/_astro/root.js"><link rel="stylesheet" href="/_astro/a.css"></head>'
  + '<body><astro-island uid="x"></astro-island><script type="module" src="/_astro/root.js"></script></body></html>';

/** A small chat/dist: pages, hashed files, the service worker. */
function makeDist() {
  const dist = temp('dist');
  const files: Record<string, string> = {
    '/index.html': PAGE,
    '/s/index.html': PAGE.replace('x', 'y'),
    '/404.html': '<!doctype html><html><body>404</body></html>',
    '/offline.html': '<!doctype html><html><body>offline</body></html>',
    '/_astro/root.js': 'export {}',
    '/_astro/a.css': 'body{}',
    '/sw.js': 'self.addEventListener("fetch",()=>{})',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dist, path)), { recursive: true });
    writeFileSync(join(dist, path), body);
  }
  return dist;
}

/** The manifest written into the dist as `pnpm build:chat` does. */
function writeManifest(dist: string, source = { commit: COMMIT, clean: true }) {
  const bytes = serializeManifest(buildManifest(dist, source));
  mkdirSync(join(dist, '.well-known'), { recursive: true });
  writeFileSync(join(dist, MANIFEST_PATH), bytes);
  return bytes;
}

const testKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, release: p256PublicKey(publicKey.export({ type: 'spki', format: 'pem' })) };
};

/** Rekor v1's HTTP API in front of a LocalLog. */
function rekorServer(local: LocalLog) {
  const find = (predicate: (e: { local: number; body: Buffer }) => boolean) => local.entries.findIndex(predicate);
  return async (url: string, init: RequestInit = {}) => {
    const { pathname, searchParams } = new URL(url);
    const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
    if (init.method === 'POST' && pathname === '/api/v1/log/entries') {
      const body = Buffer.from(String(init.body));
      const seen = find((e) => e.body.equals(body));
      if (seen >= 0) return json({ code: 409 }, 409, { location: `/api/v1/log/entries/${Object.keys(local.answer(seen))[0]}` });
      const n = local.add(JSON.parse(String(init.body)));
      return json(local.answer(n), 201);
    }
    if (init.method === 'POST' && pathname === '/api/v1/index/retrieve') {
      const { hash, publicKey } = JSON.parse(String(init.body));
      const matches = (e: { body: Buffer }) => {
        const { spec } = JSON.parse(e.body.toString());
        return hash ? spec.data.hash.value === hash.slice('sha256:'.length) : spec.signature.publicKey.content === publicKey.content;
      };
      return json(local.entries.filter(matches).map((e) => leafHash(e.body).toString('hex')));
    }
    if (pathname.startsWith('/api/v1/log/entries/')) {
      const n = find((e) => leafHash(e.body).toString('hex') === pathname.slice(-64));
      return n >= 0 ? json(local.answer(n)) : json({ code: 404 }, 404);
    }
    if (pathname === '/api/v1/log/entries' && searchParams.has('logIndex')) {
      const n = find((e) => local.offset + e.local === Number(searchParams.get('logIndex')));
      return n >= 0 ? json(local.answer(n)) : json({ code: 404 }, 404);
    }
    return json({ code: 404 }, 404);
  };
}

/** A page as the Worker serves it: this request's nonce on every script and module preload start tag. */
const withNonces = (page: string, nonce = NONCE) => page
  .replace(/<!--[\s\S]*?-->|<title>[\s\S]*?<\/title>|<(script)\b([^<>]*)>([\s\S]*?)<\/script>|<link rel="modulepreload"[^<>]*>/g, (token, script, attributes, content) => {
    if (token.startsWith('<!--') || token.startsWith('<title>')) return token;
    if (script) return `<script${attributes} nonce="${nonce}">${content}</script>`;
    return `${token.slice(0, -1)} nonce="${nonce}">`;
  });

/** chat.chutes.ai in front of a dist: pages with a fresh nonce on every script and module preload, as the Worker does. */
function siteServer(dist: string, { tamper }: { tamper?: (path: string, body: Buffer) => Buffer } = {}) {
  const byUrl = new Map<string, string>();
  for (const { path } of distFiles(dist)) byUrl.set(servedUrlPath(path), path);
  byUrl.set(MANIFEST_PATH, MANIFEST_PATH);
  byUrl.set(BUNDLE_PATH, BUNDLE_PATH);
  return async (url: string) => {
    const { pathname } = new URL(url);
    const path = byUrl.get(pathname);
    let body: Buffer;
    try {
      body = readFileSync(join(dist, path ?? '/missing'));
    } catch {
      return new Response('<!doctype html><html><body>404</body></html>', { status: 404, headers: { 'content-type': 'text/html' } });
    }
    const headers: Record<string, string> = {};
    if (path!.endsWith('.html') && path !== '/offline.html') {
      headers['content-security-policy'] = `script-src 'nonce-${NONCE}' 'strict-dynamic'`;
      body = Buffer.from(withNonces(body.toString()));
    }
    if (tamper) body = tamper(path!, body);
    return new Response(new Uint8Array(body), { status: 200, headers });
  };
}

const GITHUB_API = 'https://api.github.com/repos/chutesai/chutes-chat';

/**
 * GitHub's commits and contents APIs over the public source repository: `snapshots` are the commits on main that changed
 * the source record, newest first, each with the chutes-website commit it names.
 */
function githubServer(snapshots: Array<{ sha: string; source: string; message?: string }>) {
  return async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/repos/chutesai/chutes-chat/commits') {
      expect(searchParams.get('sha')).toBe('main');
      expect(searchParams.get('path')).toBe(SOURCE_RECORD_PATH);
      const page = Number(searchParams.get('page')), size = Number(searchParams.get('per_page'));
      const list = snapshots.slice((page - 1) * size, page * size).map(({ sha, source, message }) => ({ sha, commit: { message: message ?? snapshotMessage(source) } }));
      return Response.json(list);
    }
    const found = snapshots.find(({ sha }) => pathname === `/repos/chutesai/chutes-chat/contents/${SOURCE_RECORD_PATH}` && searchParams.get('ref') === sha);
    if (found) return new Response(new Uint8Array(serializeSourceRecord(found.source)), { status: 200 });
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
}

/** The site, the log and GitHub's API (`onMain`: whether the public source repository's main holds the release). */
const route = (site: ReturnType<typeof siteServer>, rekor: ReturnType<typeof rekorServer>, { onMain = true } = {}) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://local-rekor.invalid')) return rekor(url, init);
    if (url.startsWith('https://api.github.com/')) return githubServer(onMain ? [{ sha: SNAPSHOT, source: COMMIT }] : [])(url);
    return site(url);
  }) as typeof fetch;

describe('the asset manifest', () => {
  it('lists every served file sorted, with size and sha256, and is the same for the same bytes', () => {
    const dist = makeDist();
    const manifest = buildManifest(dist, { commit: COMMIT, clean: true });
    expect(manifest.files.map((f: { path: string }) => f.path)).toEqual(['/404.html', '/_astro/a.css', '/_astro/root.js', '/index.html', '/offline.html', '/s/index.html', '/sw.js']);
    expect(manifest.files[3]).toEqual({ path: '/index.html', size: PAGE.length, sha256: sha256Hex(Buffer.from(PAGE)) });
    const bytes = writeManifest(dist);
    // The manifest and its bundle are never listed: a second run gives the same bytes.
    writeFileSync(join(dist, BUNDLE_PATH), '{}');
    expect(serializeManifest(buildManifest(dist, { commit: COMMIT, clean: true })).equals(bytes)).toBe(true);
    expect(parseManifest(bytes)).toEqual(manifest);
  });

  it('refuses a build the asset server would not serve as listed', () => {
    const cases: Array<[string, (dist: string) => void, RegExp]> = [
      ['a symlink', (dist) => symlinkSync('/etc/hostname', join(dist, 'link.txt')), /symlink/],
      ['_headers', (dist) => writeFileSync(join(dist, '_headers'), '/*\n  x: y'), /asset server/],
      ['an odd name', (dist) => writeFileSync(join(dist, 'a b.js'), ''), /outside/],
      ['a page with a nonce', (dist) => writeFileSync(join(dist, 'n.html'), '<script nonce="x"></script>'), /nonce/],
    ];
    for (const [, make, error] of cases) {
      const dist = makeDist();
      make(dist);
      expect(() => buildManifest(dist, { commit: COMMIT, clean: true })).toThrow(error);
    }
  });

  it('parses only its own canonical form', () => {
    const dist = makeDist();
    const bytes = writeManifest(dist);
    const value = JSON.parse(bytes.toString());
    const bad = (mutate: (v: typeof value) => void) => {
      const copy = structuredClone(value);
      mutate(copy);
      return serializeManifest(copy);
    };
    expect(() => parseManifest(Buffer.from(JSON.stringify(value)))).toThrow(/canonical/);
    expect(() => parseManifest(bad((v) => { v.files.reverse(); }))).toThrow(/sorted/);
    expect(() => parseManifest(bad((v) => { v.files[0].path = '/../x'; }))).toThrow(/bad path/);
    expect(() => parseManifest(bad((v) => { v.files[0].path = MANIFEST_PATH; }))).toThrow(/bad path/);
    expect(() => parseManifest(bad((v) => { v.extra = 1; }))).toThrow(/members/);
    expect(() => parseManifest(bad((v) => { v.commit = 'main'; }))).toThrow(/commit/);
    expect(() => parseManifest(bad((v) => { v.files[0].sha256 = 'A'.repeat(64); }))).toThrow(/sha256/);
  });

  it('maps files to the paths the asset server answers them at', () => {
    expect(servedUrlPath('/index.html')).toBe('/');
    expect(servedUrlPath('/s/index.html')).toBe('/s/');
    expect(servedUrlPath('/404.html')).toBe('/404');
    expect(servedUrlPath('/_astro/a.js')).toBe('/_astro/a.js');
    expect(isServedPath('/.well-known/x.json')).toBe(true);
    expect(isServedPath('/a/../b')).toBe(false);
  });

  it('removes exactly the nonce the Worker adds to script and module preload start tags', () => {
    expect(pageAsBuilt(Buffer.from(withNonces(PAGE)), NONCE).toString()).toBe(PAGE);
    // The same text inside a script, a comment or a title, or on another kind of link, is kept as served.
    for (const text of [
      `"<script nonce=\\"${NONCE}\\">"`,
      `<!-- <script nonce="${NONCE}"> -->`,
      `<title><link rel="modulepreload" nonce="${NONCE}"></title>`,
      `<link rel="stylesheet" href="/b.css" nonce="${NONCE}">`,
    ]) {
      const built = PAGE.replace('(function(){})()', text.startsWith('"') ? text : '(function(){})()').replace('<head>', text.startsWith('"') ? '<head>' : `<head>${text}`);
      const served = withNonces(built);
      expect(pageAsBuilt(Buffer.from(served), NONCE).toString()).toBe(built);
    }
  });

  it('refuses a page where a script or module preload lacks this request\'s nonce (one the CSP would block)', () => {
    const served = withNonces(PAGE);
    for (const page of [
      served.replace(`<script nonce="${NONCE}">`, '<script>'),
      served.replace(`<script nonce="${NONCE}">`, '<script nonce="AAAAAAAAAAAAAAAAAAAAAA==">'),
      served.replace(`<script nonce="${NONCE}">`, `<script nonce="${NONCE}" type="module">`),
      served.replace(`href="/_astro/root.js" nonce="${NONCE}">`, 'href="/_astro/root.js">'),
    ]) {
      expect(() => pageAsBuilt(Buffer.from(page), NONCE)).toThrow(/nonce/);
    }
    expect(() => pageAsBuilt(Buffer.from(served), 'x')).toThrow(/nonce/);
    expect(() => pageAsBuilt(Buffer.from(served), null as unknown as string)).toThrow(/nonce/);
  });
});

describe('Rekor entries', () => {
  const fixture = JSON.parse(readFileSync(new URL('./testdata/rekor-entry-4193250001.json', import.meta.url), 'utf8'));
  const [uuid, entry] = entryOfAnswer(fixture);
  const body = JSON.parse(Buffer.from(entry.body, 'base64').toString());
  const signer = p256PublicKey(Buffer.from(body.spec.signature.publicKey.content, 'base64'));
  const digest = Buffer.from(body.spec.data.hash.value, 'hex');
  const log = pinnedRekor();
  const check = (e: typeof entry, u = uuid) => verifyEntry(u, e, { artifactSha256: digest, release: signer, log, now: entry.integratedTime + 60 });

  it('pins the public log: Sigstore trusted root log id, the key the repository carries', () => {
    expect(log.logId).toBe(REKOR_LOG_ID);
    expect(log.url).toBe('https://rekor.sigstore.dev');
    expect(sha256Hex(releaseKey().spki)).toBe('270e11f7c7762df7eb0c392511be7781cebab9e710e556ca6fea485de2026017');
  });

  it('verifies a real answer of rekor.sigstore.dev (log index 4193250001): SET, inclusion proof, checkpoint', () => {
    const summary = check(entry);
    expect(summary.logIndex).toBe(4193250001);
    expect(summary.treeSize).toBe(4193400533);
  });

  it('refuses every tampering', () => {
    const mutate = (change: (e: typeof entry) => void) => {
      const copy = structuredClone(entry);
      change(copy);
      return copy;
    };
    const otherBody = Buffer.from(canon({ ...body, spec: { ...body.spec, data: { hash: { algorithm: 'sha256', value: 'b'.repeat(64) } } } }));
    expect(() => check(mutate((e) => { e.body = otherBody.toString('base64'); }))).toThrow(/another_artifact/);
    expect(() => check(mutate((e) => { e.integratedTime += 1; }))).toThrow(/set_signature_invalid/);
    expect(() => check(mutate((e) => { e.logIndex += 1; }))).toThrow(/set_signature_invalid/);
    expect(() => check(mutate((e) => { e.verification.inclusionProof.hashes[3] = '0'.repeat(64); }))).toThrow(/does_not_reach_its_root/);
    expect(() => check(mutate((e) => { e.verification.inclusionProof.checkpoint = e.verification.inclusionProof.checkpoint.replace(/— (\S+) (\S+)/, '— $1 AAAA$2'); }))).toThrow(/checkpoint/);
    expect(() => check(entry, `${uuid.slice(0, 16)}${'0'.repeat(64)}`)).toThrow(/another_leaf/);
    expect(() => verifyEntry(uuid, entry, { artifactSha256: digest, release: testKey().release, log, now: entry.integratedTime })).toThrow(/another_key/);
    expect(() => verifyEntry(uuid, entry, { artifactSha256: digest, release: signer, log: new LocalLog().log })).toThrow(/another_log/);
  });

  it('computes RFC 9162 roots past 2^31 leaves', () => {
    const proof = entry.verification.inclusionProof;
    const root = rootFromInclusionProof(proof.logIndex, proof.treeSize, leafHash(Buffer.from(entry.body, 'base64')), proof.hashes.map((h: string) => Buffer.from(h, 'hex')));
    expect(root.toString('hex')).toBe(proof.rootHash);
  });

  it('writes a Sigstore bundle that verifies on its own, and a local log is refused under the pinned key', () => {
    const { privatePem, release } = testKey();
    const artifact = Buffer.from('manifest');
    const signature = signArtifact(privatePem, artifact);
    const local = new LocalLog();
    const n = local.add(proposedEntry(sha256(artifact), signature, release.pem));
    const [, logged] = entryOfAnswer(local.answer(n));
    const bundle = bundleOf(logged, sha256(artifact), signature, release);
    expect(verifyBundle(bundle, artifact, { release, log: local.log }).logIndex).toBe(1005);
    expect(() => verifyBundle(bundle, Buffer.from('other'), { release, log: local.log })).toThrow(/another_artifact/);
    expect(() => verifyBundle(bundle, artifact, { release, log })).toThrow(/another_log/);
  });
});

describe('the release step and the deployment check', () => {
  async function released({ dry = false } = {}) {
    const dist = makeDist();
    const manifestBytes = writeManifest(dist);
    const { privatePem, release } = testKey();
    const local = new LocalLog();
    const rekor = rekorServer(local);
    const ledger = join(temp('ledger'), 'releases.jsonl');
    const outDir = join(temp('out'), 'run');
    const lines: string[] = [];
    const result = await signAndLog(dist, manifestBytes, parseManifest(manifestBytes), {
      privateKeyPem: privatePem, release, log: local.log, dry, ledger: dry ? undefined : ledger, outDir, publicSource: dry ? null : PUBLIC_SOURCE,
      fetchImpl: ((url: string, init?: RequestInit) => rekor(String(url), init)) as typeof fetch, out: (line: string) => lines.push(line),
    });
    return { dist, manifestBytes, release, local, rekor, ledger, outDir, lines, result };
  }

  const keyFile = (log: LocalLog) => {
    const path = join(temp('rekor-key'), 'rekor.pub');
    writeFileSync(path, log.publicPem);
    return path;
  };

  it('logs the manifest, writes its bundle into the build and one ledger line', async () => {
    const { dist, manifestBytes, release, local, ledger, outDir, result, lines } = await released();
    const bundle = JSON.parse(readFileSync(join(dist, BUNDLE_PATH), 'utf8'));
    expect(verifyBundle(bundle, manifestBytes, { release, log: local.log }).uuid).toBe(result.summary.uuid.slice(-64));
    expect(result.summary.uuid).toMatch(/^[0-9a-f]{80}$/);
    const [line] = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(line).toMatchObject({
      schema: 'chutes-chat-release/1', commit: COMMIT, manifest_sha256: sha256Hex(manifestBytes), files: 7,
      rekor: { url: 'https://local-rekor.invalid', log_index: result.summary.logIndex, uuid: result.summary.uuid },
      release_key_spki_sha256: sha256Hex(release.spki),
      public_source: { repository: 'https://github.com/chutesai/chutes-chat', commit: SNAPSHOT },
    });
    expect(JSON.parse(readFileSync(join(outDir, 'public-source.json'), 'utf8'))).toEqual({ ...PUBLIC_SOURCE, source_commit: COMMIT });
    expect(lines.some((l) => l.startsWith('REKOR logged: index'))).toBe(true);
    // The manifest still describes the build: the bundle is not one of its files.
    expect(serializeManifest(buildManifest(dist, { commit: COMMIT, clean: true })).equals(manifestBytes)).toBe(true);
  });

  it('answers a re-run with the entry already logged (409)', async () => {
    const { local, rekor, result } = await released();
    const [, logged] = entryOfAnswer(local.answer(0));
    const proposed = JSON.parse(Buffer.from(logged.body, 'base64').toString());
    const fetchImpl = ((url: string, init?: RequestInit) => rekor(String(url), init)) as typeof fetch;
    const [answer, already] = await upload(local.log, proposed, { fetchImpl });
    expect(already).toBe(true);
    expect(Object.keys(answer)[0]).toBe(result.summary.uuid);
    expect(local.entries).toHaveLength(1);
  });

  it('dry: a local log only, nothing written into the build, its bundle refused under the pinned key', async () => {
    const { dist, outDir, lines } = await released({ dry: true });
    expect(() => statSync(join(dist, BUNDLE_PATH))).toThrow();
    expect(statSync(join(outDir, 'bundle.local-log.json')).isFile()).toBe(true);
    expect(lines.some((l) => l.startsWith('DRY logged in a local log only'))).toBe(true);
  });

  it('passes a deployment that serves the logged build (pages with their nonce), from the bundle and from a search', async () => {
    const { dist, release, local, rekor } = await released();
    const args = ['--origin', 'https://chat.example', '--rekor-url', local.log.url, '--rekor-key', keyFile(local)];
    const out: string[] = [];
    expect(await verifyDeployment(args, { fetchImpl: route(siteServer(dist), rekor), out: (l: string) => out.push(l), release })).toBe(0);
    expect(out.find((l) => l.startsWith('FILES'))).toBe('FILES all 7 served files match the manifest');
    expect(out.find((l) => l.startsWith('REKOR'))).toMatch(/log index 1005, .*from the bundle/);
    expect(out.some((l) => l.startsWith('RESULT PASS'))).toBe(true);
    expect(out).toContain(`MAIN https://github.com/chutesai/chutes-chat main has the snapshot of ${COMMIT}: ${SNAPSHOT}`);
    // Without the served bundle: Rekor's search by the manifest's sha256.
    rmSync(join(dist, BUNDLE_PATH));
    const searched: string[] = [];
    expect(await verifyDeployment(args, { fetchImpl: route(siteServer(dist), rekor), out: (l: string) => searched.push(l), release })).toBe(0);
    expect(searched.find((l) => l.startsWith('REKOR'))).toMatch(/from the search/);
  });

  it('fails a changed file, an unlogged manifest and another release key', async () => {
    const { dist, release, local, rekor } = await released();
    const args = ['--origin', 'https://chat.example', '--rekor-url', local.log.url, '--rekor-key', keyFile(local)];
    const run = async (fetchImpl: typeof fetch, key = release) => {
      const out: string[] = [];
      const code = await verifyDeployment(args, { fetchImpl, out: (l: string) => out.push(l), release: key });
      return { code, out };
    };
    const changed = await run(route(siteServer(dist, { tamper: (path, body) => (path === '/_astro/root.js' ? Buffer.from('fetch("https://x")') : body) }), rekor));
    expect(changed.code).toBe(1);
    expect(changed.out.some((l) => l.startsWith('FAIL https://chat.example/_astro/root.js'))).toBe(true);
    // A page with one more script, nonce and all.
    const injected = await run(route(siteServer(dist, { tamper: (path, body) => (path === '/index.html' ? Buffer.from(body.toString().replace('</body>', `<script nonce="${NONCE}">x()</script></body>`)) : body) }), rekor));
    expect(injected.out.some((l) => l.startsWith('FAIL https://chat.example/ (/index.html)'))).toBe(true);
    expect((await run(route(siteServer(dist), rekor), testKey().release)).out.some((l) => l.startsWith('FAIL Rekor'))).toBe(true);
    // A page whose script lost its nonce (the CSP would block it), and a commit that is not on main.
    const blocked = await run(route(siteServer(dist, { tamper: (path, body) => (path === '/s/index.html' ? Buffer.from(body.toString().replace(`<script nonce="${NONCE}">`, '<script>')) : body) }), rekor));
    expect(blocked.out.some((l) => l.startsWith('FAIL https://chat.example/s/ (/s/index.html)') && l.includes('nonce'))).toBe(true);
    const offMain = await run(route(siteServer(dist), rekor, { onMain: false }));
    expect(offMain.code).toBe(1);
    expect(offMain.out).toContain(`FAIL https://github.com/chutesai/chutes-chat main has no snapshot of ${COMMIT}`);
    // A rebuilt manifest that was never logged (and no bundle).
    rmSync(join(dist, BUNDLE_PATH));
    writeFileSync(join(dist, '_astro/root.js'), 'export const x = 1');
    writeManifest(dist);
    const unlogged = await run(route(siteServer(dist), rekor));
    expect(unlogged.code).toBe(1);
    expect(unlogged.out.find((l) => l.startsWith('FAIL Rekor'))).toMatch(/not in the log/);
  });

  it('attach: writes the bundle of a logged manifest into a build of the same commit, and refuses an unlogged one', async () => {
    const { dist, manifestBytes, release, local, rekor } = await released();
    const fetchImpl = ((url: string, init?: RequestInit) => rekor(String(url), init)) as typeof fetch;
    // Another build of the commit (CI's): the same manifest, no bundle.
    const other = makeDist();
    expect(writeManifest(other).equals(manifestBytes)).toBe(true);
    const lines: string[] = [];
    await attach(other, { release, log: local.log, fetchImpl, out: (l: string) => lines.push(l) });
    expect(verifyBundle(JSON.parse(readFileSync(join(other, BUNDLE_PATH), 'utf8')), manifestBytes, { release, log: local.log }).logIndex).toBe(1005);
    expect(lines[0]).toMatch(/^ATTACHED manifest .* log index 1005/);
    await expect(attach(other, { release, log: local.log, fetchImpl, out: () => {} })).rejects.toThrow(/already/);
    const unlogged = makeDist();
    writeFileSync(join(unlogged, 'sw.js'), 'changed');
    writeManifest(unlogged);
    await expect(attach(unlogged, { release, log: local.log, fetchImpl, out: () => {} })).rejects.toThrow(/not logged/);
    expect(() => statSync(join(unlogged, BUNDLE_PATH))).toThrow();
    void dist;
  });

  it('finds a release among entries of the same manifest under other keys (anyone can log a hash)', async () => {
    const dist = makeDist();
    const manifestBytes = writeManifest(dist);
    const { privatePem, release } = testKey();
    const local = new LocalLog();
    // 100 entries of the same manifest hash, logged first, each under a key of its own.
    for (let i = 0; i < 100; i += 1) {
      const other = testKey();
      local.add(proposedEntry(sha256(manifestBytes), signArtifact(other.privatePem, manifestBytes), other.release.pem));
    }
    const rekor = rekorServer(local);
    const fetchImpl = ((url: string, init?: RequestInit) => rekor(String(url), init)) as typeof fetch;
    await signAndLog(dist, manifestBytes, parseManifest(manifestBytes), {
      privateKeyPem: privatePem, release, log: local.log, dry: false, ledger: join(temp('ledger'), 'l.jsonl'),
      outDir: join(temp('out'), 'run'), publicSource: PUBLIC_SOURCE, fetchImpl, out: () => {},
    });
    const { found, refused } = await findLogged(local.log, manifestBytes, release, { fetchImpl });
    expect(found.map((f: { logIndex: number }) => f.logIndex)).toEqual([1105]);
    expect(refused).toEqual([]);
  });

  it('refuses to log a release without its public source', async () => {
    const dist = makeDist();
    const manifestBytes = writeManifest(dist);
    const { privatePem, release } = testKey();
    const local = new LocalLog();
    const rekor = rekorServer(local);
    await expect(signAndLog(dist, manifestBytes, parseManifest(manifestBytes), {
      privateKeyPem: privatePem, release, log: local.log, dry: false, ledger: join(temp('ledger'), 'l.jsonl'), outDir: join(temp('out'), 'run'),
      fetchImpl: ((url: string, init?: RequestInit) => rekor(String(url), init)) as typeof fetch, out: () => {},
    })).rejects.toThrow(/public source/);
    expect(local.entries).toHaveLength(0);
  });

  it('finds the release\'s snapshot on the public repository\'s main through every page, and sends GITHUB_TOKEN only when set', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    // 150 later snapshots first, then the release's; one decoy names the commit in its message but not in its record.
    const others = Array.from({ length: 150 }, (_, i) => ({ sha: i.toString(16).padStart(40, '0'), source: 'c'.repeat(40) }));
    const server = githubServer([...others, { sha: 'd'.repeat(40), source: 'e'.repeat(40), message: `about ${COMMIT}` }, { sha: SNAPSHOT, source: COMMIT }]);
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string> });
      return server(url);
    }) as unknown as typeof fetch;
    expect(await snapshotOnMain(COMMIT, fetchImpl, 'token-1')).toBe(SNAPSHOT);
    expect(seen.filter(({ url }) => url.includes('/commits?')).map(({ url }) => new URL(url).searchParams.get('page'))).toEqual(['1', '2']);
    expect(seen.every(({ url, headers }) => url.startsWith(GITHUB_API) && headers.authorization === 'Bearer token-1')).toBe(true);
    seen.length = 0;
    expect(await snapshotOnMain('f'.repeat(40), fetchImpl, undefined)).toBeNull();
    expect(seen.every(({ headers }) => headers.authorization === undefined)).toBe(true);
  });

  it('keeps GitHub tokens out of the build, and gives git a token for github.com only', () => {
    const env = buildEnv({ PATH: '/bin', GITHUB_TOKEN: 't', GH_TOKEN: 't', PUBLIC_X: '1', CHAT_Y: '1' });
    expect(env).toEqual({ PATH: '/bin', ASTRO_TELEMETRY_DISABLED: '1' });
    const withToken = gitEnv('token-1', { PATH: '/bin' });
    expect(withToken).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader' });
    expect(Buffer.from(withToken.GIT_CONFIG_VALUE_0.replace('Authorization: Basic ', ''), 'base64').toString()).toBe('x-access-token:token-1');
    expect(gitEnv(undefined, { PATH: '/bin' })).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0' });
    // After the caller's own git configuration variables, not over them.
    const appended = gitEnv('token-1', { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.x', GIT_CONFIG_VALUE_0: 'y' });
    expect(appended).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.x', GIT_CONFIG_VALUE_0: 'y', GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader' });
  });

  it('stops following GitHub\'s commit pages after its limit', async () => {
    const fetchImpl = (async (url: string) => Response.json(Array.from({ length: 100 }, (_, i) => ({ sha: (i + 1).toString(16).padStart(40, '0'), commit: { message: 'x' } })), { headers: { 'x-url': url } })) as unknown as typeof fetch;
    await expect(snapshotOnMain(COMMIT, fetchImpl, undefined)).rejects.toThrow(/more than 100 pages/);
  });

  it('parses its modes', () => {
    expect(parseArgs(['sign', '--key', 'k', '--ledger', 'l', '--out', 'o'])).toMatchObject({ mode: 'sign', key: 'k', ledger: 'l', out: 'o', dry: false });
    expect(parseArgs(['sign', '--key', 'k', '--dry', '--out', 'o'])).toMatchObject({ mode: 'sign', dry: true, ledger: null });
    expect(parseArgs(['attach', 'chat/dist'])).toMatchObject({ mode: 'attach', dist: 'chat/dist' });
    expect(() => parseArgs(['--key', 'k'])).toThrow(/usage/);
    expect(() => parseArgs(['sign', '--key', 'k', '--out', 'o'])).toThrow(/--ledger/);
    expect(() => parseArgs(['sign', '--key', 'k', '--ledger', 'l'])).toThrow(/--out/);
    expect(() => parseArgs(['sign', '--key', 'k', '--dry', '--ledger', 'l', '--out', 'o'])).toThrow(/--dry/);
    expect(() => parseArgs(['attach', '--key', 'k'])).toThrow(/unknown/);
  });

  it('fails a build that names no commit or a working tree with changes', async () => {
    const dist = makeDist();
    writeManifest(dist, { commit: COMMIT, clean: false });
    const out: string[] = [];
    const code = await verifyDeployment(['--origin', 'https://chat.example', '--files-only'], { fetchImpl: route(siteServer(dist), rekorServer(new LocalLog())), out: (l: string) => out.push(l) });
    expect(code).toBe(1);
    expect(out).toContain('FAIL the build does not name a commit with a clean working tree');
    expect(out).toContain('MAIN and REKOR not checked (--files-only)');
  });
});

describe('the public source snapshots', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const SOURCE_FILES = [
    '# the build',
    'package.json',
    'chat/',
    '!chat/secret.jsonc',
    '!chat/release/repository/',
    'chat/release/repository/README.md -> README.md',
    'src/lib/shared.ts',
    '',
  ].join('\n');

  /** A chutes-website checkout with a chat, a file outside the list and an executable script; returns it and HEAD. */
  function website(files: Record<string, string> = {}) {
    const root = temp('website');
    const all: Record<string, string> = {
      'package.json': '{"name":"x"}\n',
      'chat/src/a.ts': 'export const a = 1\n',
      'chat/run.sh': '#!/bin/sh\n',
      'chat/secret.jsonc': '{}\n',
      'chat/release/source-files.txt': SOURCE_FILES,
      'chat/release/repository/README.md': '# Chat\n',
      'src/lib/shared.ts': 'export {}\n',
      'src/other.ts': 'export {}\n',
      ...files,
    };
    for (const [path, body] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    chmodSync(join(root, 'chat/run.sh'), 0o755);
    git(root, 'init', '--quiet');
    return { root, commit: commitAll(root, 'website') };
  }

  const commitAll = (root: string, message: string) => {
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
    return git(root, 'rev-parse', 'HEAD');
  };

  it('parses the source file list', () => {
    const rules = parseSourceFiles(SOURCE_FILES);
    expect(rules.map(({ kind, path }) => `${kind} ${path}`)).toEqual([
      'include package.json', 'include chat/', 'exclude chat/secret.jsonc', 'exclude chat/release/repository/', 'rename README.md', 'include src/lib/shared.ts',
    ]);
    expect(rules[4]).toMatchObject({ source: 'chat/release/repository/README.md', at: 'chat/release/source-files.txt:6' });
    for (const bad of ['../x', 'a/./b', '/abs', 'a b', 'a -> b -> c', 'dir/ -> x', 'a\\b']) expect(() => parseSourceFiles(bad), bad).toThrow(/plain relative path|one ->|two files/);
  });

  it('selects exactly the listed regular files and refuses a list that does not fit the commit', () => {
    const blob = (object: string, mode = '100644') => ({ mode, type: 'blob', object });
    const tree = new Map([
      ['package.json', blob('1'.repeat(40))], ['chat/a.ts', blob('2'.repeat(40))], ['chat/x/README.md', blob('3'.repeat(40))],
      ['chat/link', blob('4'.repeat(40), '120000')], ['lib/b.ts', blob('5'.repeat(40))],
    ]);
    const select = (text: string) => selectFiles(parseSourceFiles(text), tree);
    expect(select('chat/\n!chat/link\n!chat/x/\nchat/x/README.md -> README.md\npackage.json').map(({ path, source }) => `${path}<${source}`))
      .toEqual(['README.md<chat/x/README.md', 'chat/a.ts<chat/a.ts', 'package.json<package.json']);
    expect(() => select('chat/')).toThrow(/chat\/link is not a regular file/);
    expect(() => select('nothing.txt')).toThrow(/:1: nothing.txt is not in the commit/);
    expect(() => select('none/')).toThrow(/no file under none\//);
    expect(() => select('package.json\n!lib/b.ts')).toThrow(/leaves out nothing/);
    expect(() => select('package.json\npackage.json')).toThrow(/listed twice/);
    expect(() => select('lib/b.ts -> package.json\npackage.json')).toThrow(/listed twice/);
    expect(() => select(`lib/b.ts -> ${SOURCE_RECORD_PATH}`)).toThrow(/snapshot's own/);
    expect(() => selectFiles([], new Map([[SOURCE_RECORD_PATH, blob('6'.repeat(40))]]))).toThrow(/a snapshot is made from a chutes-website commit/);
    // Names the commit has are checked too: only plain names go into the fast-import stream.
    for (const name of ['chat/a b.ts', 'chat/x\nM 100644 inline y', 'chat/"q"']) {
      expect(() => selectFiles(parseSourceFiles('chat/'), new Map([[name, blob('7'.repeat(40))]])), name).toThrow(/not a plain path/);
    }
  });

  it('keeps the source record canonical', () => {
    const bytes = serializeSourceRecord(COMMIT);
    expect(JSON.parse(bytes.toString())).toEqual({ schema: 'chutes-chat-source/1', repository: 'https://github.com/chutesai/chutes-website', commit: COMMIT });
    expect(parseSourceRecord(bytes).commit).toBe(COMMIT);
    expect(() => parseSourceRecord(Buffer.from(JSON.stringify(JSON.parse(bytes.toString()))))).toThrow(/not a chutes-chat-source\/1 record/);
    expect(() => parseSourceRecord(Buffer.from(bytes.toString().replace('chutes-website', 'other')))).toThrow(/record/);
    expect(() => parseSourceRecord(Buffer.from('x'))).toThrow(/not JSON/);
    expect(() => serializeSourceRecord('main')).toThrow(/40-hex/);
  });

  it('commits a snapshot that holds the listed files unchanged and the record, and builds as the commit', () => {
    const { root, commit } = website();
    const dir = join(temp('local'), 'chutes-chat');
    const snapshot = localSnapshot(root, commit, dir);
    expect(snapshot.created).toBe(true);
    const tree = treeOf(dir, snapshot.commit);
    expect([...tree.keys()].sort()).toEqual(['README.md', 'chat/release/source-files.txt', 'chat/release/source.json', 'chat/run.sh', 'chat/src/a.ts', 'package.json', 'src/lib/shared.ts']);
    // The same blobs as the commit's (so the same bytes), the same modes, and the record naming the commit.
    const source = treeOf(root, commit);
    for (const [path, entry] of tree) if (path !== SOURCE_RECORD_PATH) expect(entry).toEqual(source.get(path === 'README.md' ? 'chat/release/repository/README.md' : path));
    expect(tree.get('chat/run.sh')!.mode).toBe('100755');
    expect(tree.get(SOURCE_RECORD_PATH)!.object).toBe(blobId(serializeSourceRecord(commit)));
    expect(git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%at|%ct|%s', snapshot.commit))
      .toBe(`${SNAPSHOT_IDENTITY}|${SNAPSHOT_IDENTITY}|${git(root, 'log', '-1', '--format=%ct')}|${git(root, 'log', '-1', '--format=%ct')}|Chutes Chat at chutes-website ${commit}`);
    // A build there names the chutes-website commit, with a clean tree.
    expect(gitSource(dir)).toEqual({ commit, clean: true, snapshot: snapshot.commit });
    expect(gitSource(root)).toEqual({ commit, clean: true, snapshot: null });
    writeFileSync(join(dir, 'chat/src/a.ts'), 'changed\n');
    expect(gitSource(dir)).toMatchObject({ commit, clean: false });
    // A commit made on top of the snapshot is the build of no commit.
    const fork = commitAll(dir, 'a change on top');
    expect(gitSource(dir)).toEqual({ commit: null, clean: false, snapshot: fork });
  });

  it('refuses a commit that carries a source record, and a snapshot whose record is not canonical', () => {
    const { root } = website({ [SOURCE_RECORD_PATH]: serializeSourceRecord(COMMIT).toString() });
    expect(() => planSnapshot(root, 'HEAD')).toThrow(/a snapshot is made from a chutes-website commit/);
    // A checkout with a hand-written record: the build refuses it rather than naming another commit.
    expect(gitSource(root)).toMatchObject({ commit: COMMIT, snapshot: git(root, 'rev-parse', 'HEAD') });
    writeFileSync(join(root, SOURCE_RECORD_PATH), '{"commit":"x"}');
    commitAll(root, 'bad record');
    expect(() => gitSource(root)).toThrow(/not a chutes-chat-source\/1 record/);
  });

  it('adds each release on top of the public main, reuses a snapshot already there, and finds each by its commit', () => {
    const { root, commit: first } = website();
    const remote = temp('remote');
    git(remote, 'init', '--quiet', '--bare');
    // The first snapshot, into an empty repository: a root commit.
    const cloneA = join(temp('clone'), 'c');
    const a = remoteSnapshot(root, first, cloneA, remote);
    expect(a).toMatchObject({ parent: null, created: true });
    pushSnapshot(cloneA, a.commit);
    expect(git(remote, 'rev-parse', 'main')).toBe(a.commit);
    // The same release again (a run that stopped after the push): main's head is the snapshot.
    const again = remoteSnapshot(root, first, join(temp('clone'), 'c'), remote);
    expect(again).toMatchObject({ parent: a.commit, commit: a.commit, created: false });
    // The next release: a child of main. A change outside the list changes only the record.
    writeFileSync(join(root, 'src/other.ts'), 'export const changed = 1\n');
    const second = commitAll(root, 'outside the list');
    const cloneB = join(temp('clone'), 'c');
    const b = remoteSnapshot(root, second, cloneB, remote);
    expect(b).toMatchObject({ parent: a.commit, created: true });
    expect(git(cloneB, 'diff', '--name-only', a.commit, b.commit)).toBe(SOURCE_RECORD_PATH);
    pushSnapshot(cloneB, b.commit);
    expect(git(cloneB, 'rev-parse', 'HEAD')).toBe(b.commit);
    // Two snapshots made on the same main: the second push is not a fast-forward, and is refused.
    writeFileSync(join(root, 'chat/src/a.ts'), 'export const a = 2\n');
    const third = commitAll(root, 'third');
    writeFileSync(join(root, 'chat/src/a.ts'), 'export const a = 3\n');
    const fourth = commitAll(root, 'fourth');
    const [stale, current] = [join(temp('clone'), 'c'), join(temp('clone'), 'c')];
    const c = remoteSnapshot(root, third, stale, remote);
    const d = remoteSnapshot(root, fourth, current, remote);
    pushSnapshot(current, d.commit);
    expect(() => pushSnapshot(stale, c.commit)).toThrow(/git push/);
    expect(git(remote, 'rev-parse', 'main')).toBe(d.commit);
    // A main whose head is not a snapshot is refused.
    const other = join(temp('clone'), 'c');
    git(temp('cwd'), 'clone', '--quiet', remote, other);
    writeFileSync(join(other, 'extra.txt'), 'x\n');
    commitAll(other, 'not a snapshot');
    git(other, 'push', '--quiet', 'origin', 'HEAD:refs/heads/side');
    const sideRemote = temp('side');
    git(sideRemote, 'init', '--quiet', '--bare');
    git(other, 'push', '--quiet', sideRemote, 'HEAD:refs/heads/main');
    expect(() => remoteSnapshot(root, fourth, join(temp('clone'), 'c'), sideRemote)).toThrow(/is not a snapshot/);
    // Each release is found by its chutes-website commit.
    const view = join(temp('view'), 'v');
    git(temp('cwd'), 'clone', '--quiet', remote, view);
    expect(findSnapshot(view, 'origin/main', first)).toBe(a.commit);
    expect(findSnapshot(view, 'origin/main', second)).toBe(b.commit);
    expect(findSnapshot(view, 'origin/main', 'f'.repeat(40))).toBeNull();
    expect(() => findSnapshot(view, 'origin/main', 'main')).toThrow(/40-hex/);
  });
});
