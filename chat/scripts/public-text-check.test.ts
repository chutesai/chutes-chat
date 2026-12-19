// @vitest-environment node
// The public-text check: its pattern and allow files, comment extraction, and the check over files and a checkout.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOW, DEFAULT_PATTERNS, checkCheckout, checkFiles, checkText, commentParts, globRegex, main, parseAllow,
  parsePatterns,
} from './public-text-check.mjs';

const RULES = parsePatterns(readFileSync(DEFAULT_PATTERNS, 'utf8'));
const NO_ALLOW = () => parseAllow('');
const hitsOf = (path: string, text: string, allow = NO_ALLOW()) => checkText(path, text, RULES, allow).map((hit) => hit.rule);

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'public-text-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One line each rule must flag, and a close line it must leave alone, as a TypeScript comment. */
const EXAMPLES: Record<string, [string, string]> = {
  todo: ['// TODO: handle the retry', '// Retries once, then reports the error'],
  hedge: ['// Uses the first instance for now', '// Uses the first verified instance'],
  'work-item': ['// The cancel path (WS2.1)', '// The cancel path'],
  phase: ['await requirePhase2Backend(page)', 'await requireMediaRoutes(page)'],
  'phase-file': ['chat/e2e/phase2-helpers.ts', 'chat/e2e/media-helpers.ts'],
  'review-ref': ['// Added after the security review', '// Refuses a key the listing did not name'],
  'design-doc': ['// See E2EE-INFERENCE-DESIGN.md 6.1', '// See README.md'],
  'pr-ref': ['// Fixed in PR #42', '// Checks the nonce before decrypting'],
  'line-ref': ['// As in api.ts:1102', '// As in api.ts errorMessageFor'],
  history: ['// This used to call the server', '// This calls the instance directly'],
  incident: ['// staging showed a toast overflow', '// Long words wrap inside the toast'],
  filler: ['// Note that the key is wrapped', '// The key is wrapped'],
  'shouty-value': ["const host = 'EVIL'", "const host = 'other.example'"],
  'hostile-value': ["const url = 'https://evil.example/x'", "const url = 'https://untrusted.example/x'"],
  'shouty-comment': ['// Never read it, NOT even once', '// Never read it'],
  'home-path': ["const dir = '/home/alice/chat'", "const dir = join(root, 'chat')"],
};

describe('the pattern file', () => {
  it('parses, and every rule has an example', () => {
    expect(RULES.length).toBeGreaterThan(10);
    expect(RULES.map((rule) => rule.id).sort()).toEqual(Object.keys(EXAMPLES).sort());
  });

  it.each(Object.entries(EXAMPLES))('%s flags its example and leaves the plain form alone', (id, [bad, good]) => {
    const pathRule = RULES.find((rule) => rule.id === id)?.scope === 'path';
    expect(pathRule ? hitsOf(bad, '') : hitsOf('chat/src/a.ts', bad)).toContain(id);
    expect(pathRule ? hitsOf(good, '') : hitsOf('chat/src/a.ts', good)).not.toContain(id);
  });

  it('catches phase names in identifiers, imports and titles', () => {
    for (const line of [
      "import { x } from './phase2-helpers'", 'const phase1 = 1', "it('Phase 0 flow')", '// the phase 1 rows',
      'function Phase2Panel() {}', 'const PHASE2 = 1', 'const phase_2 = 1',
    ]) {
      expect(hitsOf('chat/src/a.ts', line)).toContain('phase');
    }
  });

  it('refuses a malformed rule and the g and y flags', () => {
    expect(() => parsePatterns('broken rule')).toThrow(/patterns:1: not a rule/);
    expect(() => parsePatterns('x text /a/g message')).toThrow(/flags g and y/);
    expect(parsePatterns('# a comment\n\nx comment /a\\/b/i message here')[0]).toMatchObject({ id: 'x', scope: 'comment', message: 'message here' });
  });

  it('reads runtime wording and ordinary code as plain text', () => {
    for (const line of [
      '// Let go of the URL once the view no longer needs it',
      '// Not yet resolved: the load is still running',
      '// An edge can still serve the old version of the page',
      '// Restores the previously selected model',
      "const vector = 'aGVsbG8+FE12/x='",
      '/** Reads a BE32 length prefix */',
      "const mask = 'XXX-XXX'",
      'const multiphase = 1',
      "page.route('**/api/*', handler)\nconst ONLY = 1",
      "const s = 'a // NOT a comment'",
    ]) expect(hitsOf('chat/src/a.ts', line)).toEqual([]);
    expect(hitsOf('docs/schema.md', 'id TEXT NOT NULL; clients MUST send it')).toEqual([]);
  });
});

describe('comment extraction', () => {
  it('takes // and /* */ comments, not URLs or code', () => {
    const parts = commentParts('a.ts', [
      "const url = 'https://example.com' // the origin",
      '/* one',
      '   two */ const x = 1',
      'const y = 2',
    ].join('\n'));
    expect(parts[0].trim()).toBe('the origin');
    expect(parts[1].trim()).toBe('one');
    expect(parts[2].trim()).toBe('two');
    expect(parts[3]).toBe('');
  });

  it('takes # comments in shell files, skipping the shebang, and every line of Markdown', () => {
    expect(commentParts('run.sh', '#!/usr/bin/env bash\necho hi # greet\nexport A=1')).toEqual(['', ' greet', '']);
    expect(commentParts('README.md', 'one\ntwo')).toEqual(['one', 'two']);
  });

  it('takes HTML comments in pages', () => {
    expect(commentParts('page.html', '<p>text</p><!-- a note -->').join('').trim()).toBe('a note');
  });

  it('leaves strings, regexes, templates and JSX text alone', () => {
    const source = [
      "const glob = '**/api/*' // one",
      'const re = /["\'/]+/g',
      'const t = `a // b ${x /* two */} c /* d */`',
      "const el = <p>Don't open https://example.com /* here */</p>",
      '{/* three */}',
    ].join('\n');
    expect(commentParts('a.tsx', source).map((part) => part.trim())).toEqual(['one', '', 'two', '', 'three']);
  });

  it('reads an Astro file\'s frontmatter as TypeScript and the rest as HTML', () => {
    const source = ['---', "const a = '/* no */' // yes", '---', '<p>x</p><!-- note -->'].join('\n');
    expect(commentParts('page.astro', source).map((part) => part.trim())).toEqual(['', 'yes', '', 'note']);
  });

  it('runs comment rules on comments only and text rules on whole lines', () => {
    expect(hitsOf('a.ts', "throw new Error('NOT FOUND')")).toEqual([]);
    expect(hitsOf('a.ts', '// NOT here')).toEqual(['shouty-comment']);
    expect(hitsOf('a.ts', "const label = 'Phase 2'")).toEqual(['phase']);
  });
});

describe('the allow file', () => {
  it('needs a reason for every entry', () => {
    expect(() => parseAllow('exclude third_party/**')).toThrow(/needs a reason/);
    expect(() => parseAllow('allow a.ts todo')).toThrow(/needs a reason/);
    expect(() => parseAllow('allow a.ts -- why')).toThrow(/not an entry/);
    expect(() => parseAllow('permit a.ts -- why')).toThrow(/not an entry/);
    expect(parseAllow('allow a.ts phase "x -- y" -- the reason').allows[0]).toMatchObject({ contains: 'x -- y', reason: 'the reason' });
  });

  it('excludes files and excuses hits on matching lines only', () => {
    const allow = parseAllow([
      'exclude vendor/** -- third-party code',
      'allow src/*.ts phase "Phase 1 rows" -- the stored format\'s name',
    ].join('\n'));
    const files = [
      { path: 'vendor/x/a.ts', read: () => Buffer.from('// TODO later') },
      { path: 'src/a.ts', read: () => Buffer.from('// Reads Phase 1 rows\n// Phase 2 only') },
    ];
    const result = checkFiles(files, RULES, allow);
    expect(result.checked).toBe(1);
    expect(result.hits.map((hit) => `${hit.path}:${hit.line} ${hit.rule}`)).toEqual(['src/a.ts:2 phase']);
    expect(result.unused).toEqual([]);
  });

  it('checks the path of every file, binary and excluded ones too, and excuses a path by its text', () => {
    const allow = parseAllow([
      'exclude vendor/** -- third-party code',
      'allow docs/*.md phase-file "phase1-notes" -- an upstream file name',
    ].join('\n'));
    const files = [
      { path: 'chat/public/phase2-banner.png', read: () => Buffer.from([0x89, 0x50]) },
      { path: 'vendor/phase3/a.ts', read: () => Buffer.from('// TODO later') },
      { path: 'docs/phase1-notes.md', read: () => Buffer.from('notes') },
    ];
    const result = checkFiles(files, RULES, allow);
    expect(result.hits.map((hit) => `${hit.path}:${hit.line} ${hit.rule}`)).toEqual([
      'chat/public/phase2-banner.png:0 phase-file', 'vendor/phase3/a.ts:0 phase-file',
    ]);
    expect(result.unused).toEqual([]);
    expect(result.checked).toBe(1);
  });

  it('reports an entry nothing uses', () => {
    const allow = parseAllow('allow src/*.ts todo -- an old exception');
    expect(checkFiles([{ path: 'src/a.ts', read: () => Buffer.from('// fine') }], RULES, allow).unused).toHaveLength(1);
  });

  it('matches globs by path segment', () => {
    expect(globRegex('**/testdata/**').test('chat/src/lib/e2e/testdata/v.json')).toBe(true);
    expect(globRegex('**/testdata/**').test('testdata/v.json')).toBe(true);
    expect(globRegex('chat/e2e/*.ts').test('chat/e2e/a.ts')).toBe(true);
    expect(globRegex('chat/e2e/*.ts').test('chat/e2e/stub/a.ts')).toBe(false);
  });

  it('the chat allow file parses', () => {
    expect(parseAllow(readFileSync(DEFAULT_ALLOW, 'utf8')).excludes.length).toBeGreaterThan(0);
  });
});

describe('the command', () => {
  it('fails on a hit in the named files, passes clean ones, and takes extra pattern files', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'bad.ts'), '// TODO: later\n');
    writeFileSync(join(dir, 'good.ts'), '// Retries once\nconst host = "internal-host-7"\n');
    writeFileSync(join(dir, 'private.txt'), 'private-host text /\\binternal-host-[0-9]+\\b/ A private host name.\n');
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(main(['bad.ts'], { root: dir, env: {}, out })).toBe(1);
    expect(lines.join('\n')).toMatch(/bad\.ts:1: \[todo\]/);
    expect(main(['good.ts'], { root: dir, env: {}, out })).toBe(0);
    expect(main(['good.ts'], { root: dir, env: { PUBLIC_TEXT_PATTERNS: join(dir, 'private.txt') }, out })).toBe(1);
    expect(main(['good.ts', '--patterns', join(dir, 'private.txt')], { root: dir, env: {}, out })).toBe(1);
    expect(main(['./bad.ts'], { root: dir, env: {}, out })).toBe(1);
    expect(lines.at(-2)).toMatch(/^bad\.ts:1:/);
  });

  it('checks the files a checkout publishes (chat/release/source-files.txt), not the others', () => {
    const dir = tempDir();
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    write('chat/release/source-files.txt', 'chat/src/\n');
    write('chat/src/a.ts', '// Phase 2 endpoints\n');
    write('internal/notes.ts', '// TODO: internal only\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'files');
    const result = checkCheckout(dir, { env: {} });
    expect(result.hits.map((hit) => `${hit.path} ${hit.rule}`)).toEqual(['chat/src/a.ts phase']);
  });
});
