#!/usr/bin/env node
// Checks the text of the chat's public source (the files chat/release/source-files.txt selects) against the rules in
// chat/scripts/public-text/patterns.txt: no leftover markers, hedges, work-item codes, history or filler in comments,
// test names, messages and docs. Exceptions are in chat/scripts/public-text/allow.txt, each with its reason.
//
//   node chat/scripts/public-text-check.mjs [--patterns FILE]... [--allow FILE] [FILE...]
//
// Without FILE arguments it checks the published files of the checkout (in a snapshot of a release, every tracked
// file). Extra pattern files (--patterns, or PUBLIC_TEXT_PATTERNS, colon-separated) add rules, for example the names
// of private repositories and hosts, kept outside the published files. Comments in JavaScript and TypeScript are found
// with the TypeScript parser, so run it after `pnpm install`. Exit 0: no hit, and every allow entry was used.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitSource } from './lib/build.mjs';
import { planSnapshot } from './lib/snapshot.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DEFAULT_PATTERNS = join(HERE, 'public-text', 'patterns.txt');
export const DEFAULT_ALLOW = join(HERE, 'public-text', 'allow.txt');

const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|tgz|gz|zip|pdf|bin)$/i;
const PROSE = /(?:\.(?:md|txt)$|(?:^|\/)(?:LICENSE|NOTICE|VENDORED)$)/;
const HASH_COMMENTS = /(?:\.(?:sh|py|ya?ml|toml)$|(?:^|\/)\.(?:gitignore|npmrc)$)/;
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/;
const SCOPES = new Set(['text', 'comment', 'code-comment', 'path']);

let typescript = null;
let checkoutRoot = null;
/** The TypeScript compiler of the checkout (a dependency in package.json), for finding comments. */
function ts() {
  if (typescript) return typescript;
  for (const base of [checkoutRoot, process.cwd(), HERE].filter(Boolean)) {
    try {
      typescript = createRequire(join(base, 'package.json'))('typescript');
      return typescript;
    } catch {
      // the next place
    }
  }
  throw new Error('the typescript package is not installed (run pnpm install)');
}

/**
 * Rules from a pattern file: `<id> <scope> /<regex>/<flags> <message>` per line; `#` lines and blank lines skipped.
 * Scope `text` is the whole line, `comment` the comment part (every line of Markdown and plain text), `code-comment`
 * the comment part of code files only, `path` the file's path.
 */
export function parsePatterns(text, source = 'patterns') {
  const rules = [];
  text.split('\n').forEach((line, index) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const match = /^(\S+)\s+(\S+)\s+\/((?:\\.|[^\\/])+)\/([a-z]*)\s+(.+)$/.exec(line.trim());
    if (!match || !SCOPES.has(match[2])) throw new Error(`${source}:${index + 1}: not a rule (<id> <text|comment|code-comment|path> /<regex>/<flags> <message>)`);
    const [, id, scope, body, flags, message] = match;
    if (/[gy]/.test(flags)) throw new Error(`${source}:${index + 1}: flags g and y are not allowed`);
    rules.push({ id, scope, regex: new RegExp(body, flags), message: message.trim(), at: `${source}:${index + 1}` });
  });
  return rules;
}

/** A glob over `/`-separated paths: `**` any number of directories, `*` any name part, `?` one character. */
export function globRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/**
 * The allow file: `exclude <glob> -- <reason>` (files never checked, such as third-party code) and
 * `allow <glob> <rule id or *> ["<text the line contains>"] -- <reason>` (a justified exception). Every entry needs its
 * reason.
 */
export function parseAllow(text, source = 'allow') {
  const excludes = [];
  const allows = [];
  text.split('\n').forEach((line, index) => {
    const at = `${source}:${index + 1}`;
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const match = /^(exclude|allow)\s+(\S+)(?:\s+(?!--\s)(\S+))?(?:\s+"((?:\\.|[^"\\])*)")?(?:\s+--\s+(.*))?$/.exec(line.trim());
    if (!match || (match[1] === 'exclude') !== (match[3] === undefined && match[4] === undefined)) {
      throw new Error(`${at}: not an entry (exclude <glob> -- <reason>, or allow <glob> <rule|*> ["<text>"] -- <reason>)`);
    }
    const [, kind, glob, rule, contains, reason] = match;
    if (!reason?.trim()) throw new Error(`${at}: every entry needs a reason after " -- "`);
    if (kind === 'exclude') excludes.push({ glob, regex: globRegex(glob), reason: reason.trim(), at });
    else {
      allows.push({
        glob, regex: globRegex(glob), rule, contains: contains === undefined ? null : contains.replace(/\\(.)/g, '$1'),
        reason: reason.trim(), at, used: 0,
      });
    }
  });
  return { excludes, allows };
}

/** Adds the text of comment ranges [start, end) of `text` to `parts`, one entry per line. */
function addRanges(text, ranges, parts, lineOffset = 0) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  const lineOf = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  for (const [start, end] of ranges) {
    const body = text.slice(start, end).replace(/^(?:\/[/*]|<!--)|(?:\*\/|-->)$/g, '');
    const first = lineOf(start);
    body.split('\n').forEach((piece, i) => {
      const line = lineOffset + first + i;
      parts[line] = `${parts[line] ?? ''} ${piece}`;
    });
  }
}

/** The comment ranges of JavaScript or TypeScript source, from the parser (strings, regexes and JSX are not comments). */
function scriptComments(path, text) {
  const t = ts();
  const kind = /x$/.test(path) ? t.ScriptKind.TSX : /\.[cm]?ts$/.test(path) ? t.ScriptKind.TS : t.ScriptKind.JS;
  const file = t.createSourceFile(path, text, t.ScriptTarget.Latest, true, kind);
  const seen = new Map();
  const add = (ranges) => {
    for (const range of ranges ?? []) seen.set(range.pos, range.end);
  };
  const visit = (node) => {
    if (node.kind !== t.SyntaxKind.JsxText) {
      add(t.getLeadingCommentRanges(text, node.pos));
      add(t.getTrailingCommentRanges(text, node.end));
    }
    for (const child of node.getChildren(file)) visit(child);
  };
  visit(file);
  add(t.getLeadingCommentRanges(text, file.endOfFileToken.pos));
  return [...seen].sort((a, b) => a[0] - b[0]);
}

/** `/* *\/`, `//` and `<!-- -->` comments by a line scan, for CSS, C and HTML. */
function scannedComments(text, html) {
  const ranges = [];
  let i = 0;
  while (i < text.length) {
    const candidates = [['/*', '*/'], ...(html ? [['<!--', '-->']] : [])]
      .map(([open, close]) => [text.indexOf(open, i), open, close]).filter(([at]) => at !== -1);
    if (!candidates.length) break;
    const [at, open, close] = candidates.sort((a, b) => a[0] - b[0])[0];
    const end = text.indexOf(close, at + open.length);
    const stop = end === -1 ? text.length : end + close.length;
    ranges.push([at, stop]);
    i = stop;
  }
  return ranges;
}

/**
 * The comment part of each line of a file, by its kind: the parser's comments in JavaScript and TypeScript (and an
 * Astro file's frontmatter), `/* *\/` and `<!-- -->` in CSS, C, HTML and the rest of an Astro file, `#` comments in
 * shell, Python, YAML and config files, and every line of Markdown and plain text.
 */
export function commentParts(path, text) {
  const lines = text.split('\n');
  if (PROSE.test(path)) return lines;
  if (HASH_COMMENTS.test(path)) {
    return lines.map((line, i) => {
      if (i === 0 && line.startsWith('#!')) return '';
      const at = line.search(/(?:^|\s)#/);
      return at === -1 ? '' : line.slice(at).replace(/^\s*#/, '');
    });
  }
  const parts = lines.map(() => '');
  if (SCRIPT.test(path)) {
    addRanges(text, scriptComments(path, text), parts);
  } else if (/\.astro$/.test(path) && lines[0]?.trim() === '---') {
    const end = lines.indexOf('---', 1);
    const frontmatter = lines.slice(1, end === -1 ? lines.length : end).join('\n');
    addRanges(frontmatter, scriptComments('frontmatter.ts', frontmatter), parts, 1);
    if (end !== -1) {
      const rest = lines.slice(end + 1).join('\n');
      addRanges(rest, scannedComments(rest, true), parts, end + 1);
    }
  } else {
    addRanges(text, scannedComments(text, /\.(?:html|astro|svg)$/.test(path)), parts);
  }
  return parts.map((part) => part ?? '');
}

/** The hits of `rules` in one file, minus what `allow` excuses (counting each allow entry it uses). */
export function checkText(path, text, rules, allow) {
  const lines = text.split('\n');
  const needsComments = rules.some((rule) => rule.scope === 'comment' || rule.scope === 'code-comment');
  const comments = needsComments ? commentParts(path, text) : [];
  const prose = PROSE.test(path);
  const hits = [];
  for (const rule of rules) {
    if (rule.scope === 'code-comment' && prose) continue;
    // A path rule reads the path as line 0.
    const target = rule.scope === 'path' ? [path] : rule.scope === 'text' ? lines : comments;
    target.forEach((part, index) => {
      if (!part || !rule.regex.test(part)) return;
      const line = rule.scope === 'path' ? path : lines[index];
      const excuse = allow.allows.find((entry) => (entry.rule === '*' || entry.rule === rule.id) && entry.regex.test(path)
        && (entry.contains === null || line.includes(entry.contains)));
      if (excuse) {
        excuse.used += 1;
        return;
      }
      hits.push({ path, line: rule.scope === 'path' ? 0 : index + 1, rule: rule.id, message: rule.message, text: line.trim().slice(0, 200) });
    });
  }
  return hits;
}

/** The files to check and how to read them: the published files of a checkout, or every tracked file of a snapshot. */
export function publishedFiles(root) {
  const source = gitSource(root);
  if (source.snapshot) {
    return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
      .map((path) => ({ path, read: () => readFileSync(join(root, path)) }));
  }
  const plan = planSnapshot(root, 'HEAD');
  return plan.files.map(({ path, source: from }) => ({ path, read: () => readFileSync(join(root, from)) }));
}

export function checkFiles(files, rules, allow) {
  const hits = [];
  let checked = 0;
  const pathRules = rules.filter((rule) => rule.scope === 'path');
  const textRules = rules.filter((rule) => rule.scope !== 'path');
  for (const file of files) {
    // Every file's path is checked, binary and excluded files too; their contents are not.
    hits.push(...checkText(file.path, '', pathRules, allow));
    if (BINARY.test(file.path) || allow.excludes.some((entry) => entry.regex.test(file.path))) continue;
    const bytes = file.read();
    if (bytes.includes(0)) continue;
    checked += 1;
    hits.push(...checkText(file.path, bytes.toString('utf8'), textRules, allow));
  }
  const unused = allow.allows.filter((entry) => entry.used === 0);
  return { hits, unused, checked };
}

export function parseArgs(argv, env = process.env) {
  const options = { patterns: [DEFAULT_PATTERNS], allow: DEFAULT_ALLOW, files: [] };
  for (const extra of (env.PUBLIC_TEXT_PATTERNS ?? '').split(':').filter(Boolean)) options.patterns.push(extra);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--patterns') options.patterns.push(value());
    else if (arg === '--allow') options.allow = value();
    else if (arg.startsWith('--')) throw new Error(`unknown argument ${arg}`);
    else options.files.push(arg);
  }
  return options;
}

/** The rules and allow file of `options`, with relative paths read from `root`. */
function load(options, root) {
  const path = (file) => resolve(root, file);
  const name = (file) => relative(root, path(file)) || file;
  const rules = options.patterns.flatMap((file) => parsePatterns(readFileSync(path(file), 'utf8'), name(file)));
  return { rules, allow: parseAllow(readFileSync(path(options.allow), 'utf8'), name(options.allow)) };
}

/**
 * The check of a checkout's published files: the default rules, PUBLIC_TEXT_PATTERNS, `extraPatterns` and the allow
 * file.
 */
export function checkCheckout(root, { env = process.env, extraPatterns = [] } = {}) {
  checkoutRoot = root;
  const options = parseArgs(extraPatterns.flatMap((file) => ['--patterns', file]), env);
  const { rules, allow } = load(options, root);
  return checkFiles(publishedFiles(root), rules, allow);
}

/** Runs the check; returns the exit code. */
export function main(argv, { root = process.cwd(), env = process.env, out = console.log } = {}) {
  checkoutRoot = root;
  const options = parseArgs(argv, env);
  const { rules, allow } = load(options, root);
  const files = options.files.length
    ? options.files.map((file) => {
      const absolute = resolve(root, file);
      return { path: relative(root, absolute), read: () => readFileSync(absolute) };
    })
    : publishedFiles(root);
  const { hits, unused, checked } = checkFiles(files, rules, allow);
  for (const hit of hits) out(`${hit.path}:${hit.line}: [${hit.rule}] ${hit.message}\n    ${hit.text}`);
  // An exception nothing needs is removed, so the list stays the set of real exceptions.
  if (!options.files.length) for (const entry of unused) out(`${entry.at}: allow entry matches nothing: ${entry.glob} ${entry.rule}`);
  const failed = hits.length > 0 || (!options.files.length && unused.length > 0);
  out(`public-text-check: ${checked} files, ${rules.length} rules, ${hits.length} hits${options.files.length ? '' : `, ${unused.length} unused allow entries`}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`public-text-check: ${error.message}`);
    process.exit(2);
  }
}
