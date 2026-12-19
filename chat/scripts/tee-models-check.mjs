#!/usr/bin/env node
// The language models the chat runs end-to-end encrypted (chat/src/lib/e2e/models.ts, E2E_MODELS: model id -> chute
// id), compared with the live sources. A model qualifies when:
//   - llm.chutes.ai/v1/models lists it with `confidential_compute: true` and its `chute_id`;
//   - the chute's public record, api.chutes.ai/chutes/{chute_id}, is that chute, named as the model, with `tee: true`,
//     `allow_external_egress: false` and the owner `chutes`.
//
//   node chat/scripts/tee-models-check.mjs [--write] [--report <file>] [--key-file <file>]
//
// Without --write it prints the difference. --write rewrites the map: it adds the qualifying models the map lacks (by
// model id), updates a model whose chute changed, drops a model the catalog no longer lists, and sets the time in the
// map's "Source, as of" line. A model the catalog still lists that no longer qualifies stays in the map and is reported:
// removing it is a reviewer's choice. A model id or chute id outside the expected form is reported and never written.
// --report also writes the report to a file (Markdown); --key-file writes the outcome's key (proposalKey), which does
// not depend on the catalog's order.
//
// Exit status: 0 when the map matches the live set (after --write: when nothing is left for a reviewer); 1 when it
// differs (after --write: when a kept or refused model is left for a reviewer); 2 when the sources could not be read or
// the map could not be parsed (nothing is written).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CATALOG_URL = 'https://llm.chutes.ai/v1/models';
export const CHUTE_URL = 'https://api.chutes.ai/chutes/';
export const OWNER = 'chutes';
export const MODELS_PATH = fileURLToPath(new URL('../src/lib/e2e/models.ts', import.meta.url));

// What the map may hold: an `org/name` model id and a canonical (lower-case) UUID chute id.
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CHUTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAP_START = 'export const E2E_MODELS: Readonly<Record<string, string>> = Object.freeze({';
const MAP_END = '})';
const ENTRY = /^ {2}'([^'\\]+)': '([^'\\]+)',$/;
const SOURCE_TIME = /^( \* Source, as of )(\S+):/m;
const FETCH_TIMEOUT_MS = 30_000;
const ATTEMPTS = 3;

/** The map's entries ([model, chute] in file order) and the lines they span. Throws on anything else in the map. */
export function parseMap(source) {
  const lines = source.split('\n');
  const start = lines.indexOf(MAP_START);
  if (start < 0 || lines.indexOf(MAP_START, start + 1) >= 0) throw new Error('models.ts: expected one E2E_MODELS map');
  const end = lines.indexOf(MAP_END, start + 1);
  if (end < 0) throw new Error('models.ts: the E2E_MODELS map has no end');
  const entries = [];
  const seen = new Set();
  for (let index = start + 1; index < end; index += 1) {
    const match = ENTRY.exec(lines[index]);
    if (!match) throw new Error(`models.ts:${index + 1}: not a map entry: ${JSON.stringify(lines[index])}`);
    const [, model, chute] = match;
    if (!MODEL_ID.test(model) || !CHUTE_ID.test(chute)) throw new Error(`models.ts:${index + 1}: ${model} -> ${chute} is outside the expected form`);
    if (seen.has(model)) throw new Error(`models.ts:${index + 1}: ${model} is listed twice`);
    seen.add(model);
    entries.push([model, chute]);
  }
  if (!SOURCE_TIME.test(source)) throw new Error('models.ts: no "Source, as of <time>:" line');
  return { entries, start, end, lines };
}

/** models.ts with the map's entries replaced and the "Source, as of" time set. Entries must be in the expected form. */
export function renderMap(source, entries, asOf) {
  const { start, end, lines } = parseMap(source);
  for (const [model, chute] of entries) {
    if (!MODEL_ID.test(model) || !CHUTE_ID.test(chute)) throw new Error(`refusing to write ${model} -> ${chute}`);
  }
  const body = entries.map(([model, chute]) => `  '${model}': '${chute}',`);
  return [...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join('\n').replace(SOURCE_TIME, `$1${asOf}:`);
}

/**
 * A value from the catalog or a chute record as a Markdown code span (the report goes into issues and pull requests:
 * no mentions, links or markup), printable ASCII only, at most 160 characters.
 */
export const code = (value) => {
  const text = String(value).replace(/[^\x20-\x7e]/g, '?').replace(/`/g, "'");
  return `\`${text.length > 160 ? `${text.slice(0, 160)}...` : text}\``;
};

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET a JSON document; null for a 404 when `missingOk`. Retries network failures, 429 and 5xx. */
export async function getJson(url, { fetchImpl = fetch, sleep = sleepFor, missingOk = false } = {}) {
  let problem = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (attempt > 1) await sleep((attempt - 1) * 2000);
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      problem = `${url}: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    if (response.status === 404 && missingOk) return null;
    if (response.ok) return await response.json();
    problem = `${url} answered ${response.status}`;
    if (response.status !== 429 && response.status < 500) break;
  }
  throw new Error(problem);
}

/** Why a chute's public record does not qualify as `model`'s chute ([] when it does). */
export function disqualifiers(record, chuteId, model) {
  if (!record || typeof record !== 'object') return ['no public chute record'];
  const reasons = [];
  if (record.chute_id !== chuteId) reasons.push('the record names another chute');
  if (record.name !== model) reasons.push(`the chute's name is ${code(record.name)}`);
  if (record.tee !== true) reasons.push('`tee` is not true');
  if (record.allow_external_egress !== false) reasons.push('external egress is not off');
  const owner = record.user?.username;
  if (owner !== OWNER) reasons.push(`owned by ${typeof owner === 'string' ? code(owner) : 'nobody named'}, not ${OWNER}`);
  return reasons;
}

/**
 * The live set: every TEE model of the catalog with its verdict, and every model id the catalog lists (TEE or not).
 * Throws when the catalog can't be read or names no TEE model.
 */
export async function liveModels({ fetchImpl = fetch, sleep = sleepFor } = {}) {
  const catalog = await getJson(CATALOG_URL, { fetchImpl, sleep });
  if (!catalog || !Array.isArray(catalog.data)) throw new Error(`${CATALOG_URL}: no data list`);
  const listed = new Map();
  for (const entry of catalog.data) {
    if (entry && typeof entry.id === 'string' && !listed.has(entry.id)) {
      listed.set(entry.id, { chuteId: entry.chute_id, tee: entry.confidential_compute === true });
    }
  }
  const tee = [...listed].filter(([, entry]) => entry.tee);
  if (!tee.length) throw new Error(`${CATALOG_URL}: no model with confidential_compute: true`);
  const models = [];
  for (const [model, { chuteId }] of tee) {
    if (!MODEL_ID.test(model) || typeof chuteId !== 'string' || !CHUTE_ID.test(chuteId)) {
      models.push({ model, chuteId, verdict: 'refused', reasons: ['the model id or chute id is outside the expected form'], notes: [] });
      continue;
    }
    const record = await getJson(`${CHUTE_URL}${chuteId}`, { fetchImpl, sleep, missingOk: true });
    const reasons = disqualifiers(record, chuteId, model);
    const notes = [];
    if (record && record.disabled === true) notes.push('the chute is disabled');
    models.push({ model, chuteId, verdict: reasons.length ? 'fails' : 'qualifies', reasons, notes });
  }
  return { listed, models };
}

/**
 * What --write would do to `entries`, and what is left for a reviewer.
 * - added: qualifying models the map lacks; changed: a mapped model whose catalog chute qualifies and differs;
 * - gone: mapped models the catalog no longer lists (dropped);
 * - kept: mapped models the catalog lists that don't qualify (left in the map, reported);
 * - refused: TEE models outside the expected form the map lacks; skipped: other TEE models that don't qualify;
 * - next: the map after --write (its entries in order, then the added ones by model id).
 * Every list from the catalog is in model id order, so the outcome does not depend on the catalog's order.
 */
export function compare(entries, { listed, models }) {
  const live = new Map(models.map((entry) => [entry.model, entry]));
  const mapped = new Map(entries);
  const result = { added: [], changed: [], gone: [], kept: [], refused: [], skipped: [], notes: [], next: [] };
  for (const [model, chuteId] of entries) {
    const catalog = listed.get(model);
    const entry = live.get(model);
    if (!catalog) {
      result.gone.push({ model, chuteId });
      continue;
    }
    if (!entry) {
      result.kept.push({ model, chuteId, reasons: ['the catalog lists it as not TEE'] });
      result.next.push([model, chuteId]);
    } else if (entry.verdict === 'qualifies' && entry.chuteId === chuteId) {
      result.next.push([model, chuteId]);
    } else if (entry.verdict === 'qualifies') {
      result.changed.push({ model, from: chuteId, to: entry.chuteId });
      result.next.push([model, entry.chuteId]);
    } else {
      const other = entry.chuteId === chuteId ? [] : [`the catalog names chute ${code(entry.chuteId)}`];
      result.kept.push({ model, chuteId, reasons: [...other, ...entry.reasons] });
      result.next.push([model, chuteId]);
    }
  }
  for (const entry of [...models].sort(byModel)) {
    if (entry.notes.length) result.notes.push({ model: entry.model, notes: entry.notes });
    if (mapped.has(entry.model)) continue;
    if (entry.verdict === 'qualifies') {
      result.added.push({ model: entry.model, chuteId: entry.chuteId });
      result.next.push([entry.model, entry.chuteId]);
    } else if (entry.verdict === 'refused') result.refused.push(entry);
    else result.skipped.push(entry);
  }
  return result;
}

const byModel = (a, b) => {
  const [x, y] = Array.isArray(a) ? [a[0], b[0]] : [a.model, b.model];
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * The outcome's key (12 hex digits): the map --write gives and the models left for a reviewer, in a canonical form.
 * The scheduled workflow proposes each key once.
 */
export function proposalKey(result) {
  const canonical = JSON.stringify({
    map: result.next,
    kept: result.kept.map((entry) => [entry.model, entry.chuteId]).sort(byModel),
    refused: result.refused.map((entry) => [entry.model, String(entry.chuteId)]).sort(byModel),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

/** The report (Markdown). */
export function report(entries, live, result) {
  const qualifying = live.models.filter((entry) => entry.verdict === 'qualifies').length;
  const lines = [
    `The catalog lists ${live.models.length} TEE model(s); ${qualifying} qualify. The map names ${entries.length}.`,
    '',
  ];
  const section = (title, items, line) => {
    if (!items.length) return;
    lines.push(`${title}:`, ...items.map((item) => `- ${line(item)}`), '');
  };
  section('Added (qualify, not in the map)', result.added, (item) => `${code(item.model)} ${item.chuteId}`);
  section('Chute changed (the catalog names another qualifying chute)', result.changed,
    (item) => `${code(item.model)} ${item.from} -> ${item.to}`);
  section('Dropped (the catalog no longer lists them)', result.gone, (item) => `${code(item.model)} ${item.chuteId}`);
  section('Kept, for a reviewer (still listed, no longer qualify)', result.kept,
    (item) => `${code(item.model)} ${item.chuteId}: ${item.reasons.join('; ')}`);
  section('Refused (TEE in the catalog, ids outside the expected form; never written)', result.refused,
    (item) => `${code(item.model)} ${code(item.chuteId)}`);
  section('Not added (TEE in the catalog, do not qualify)', result.skipped,
    (item) => `${code(item.model)} ${item.chuteId}: ${item.reasons.join('; ')}`);
  section('Notes', result.notes, (item) => `${code(item.model)}: ${item.notes.join('; ')}`);
  if (inSync(result)) lines.push('The map matches the live set.', '');
  return lines.join('\n');
}

/** Whether the map already is the live set (skipped models and notes aside). */
export function inSync(result) {
  return !result.added.length && !result.changed.length && !result.gone.length && !result.kept.length && !result.refused.length;
}

export function parseArgs(argv) {
  const options = { write: false, report: null, keyFile: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--write') options.write = true;
    else if (arg === '--report' && argv[index + 1]) options.report = argv[++index];
    else if (arg === '--key-file' && argv[index + 1]) options.keyFile = argv[++index];
    else throw new Error(`usage: tee-models-check.mjs [--write] [--report <file>] [--key-file <file>] (unknown argument ${JSON.stringify(arg)})`);
  }
  return options;
}

export async function main(argv, { fetchImpl = fetch, sleep = sleepFor, out = console.log, modelsPath = MODELS_PATH, now = () => new Date() } = {}) {
  const options = parseArgs(argv);
  const source = readFileSync(modelsPath, 'utf8');
  const { entries } = parseMap(source);
  const live = await liveModels({ fetchImpl, sleep });
  const result = compare(entries, live);
  // A catalog answer that drops most of the map is more likely partial than true.
  if (result.gone.length * 2 > entries.length) {
    throw new Error(`the catalog no longer lists ${result.gone.length} of the map's ${entries.length} models; refusing (a partial answer?)`);
  }
  const text = report(entries, live, result);
  out(text);
  if (options.report) writeFileSync(options.report, text);
  if (options.keyFile) writeFileSync(options.keyFile, `${proposalKey(result)}\n`);
  if (!options.write) return inSync(result) ? 0 : 1;
  const changed = JSON.stringify(result.next) !== JSON.stringify(entries);
  if (changed) {
    const asOf = `${now().toISOString().slice(0, 16)}Z`;
    writeFileSync(modelsPath, renderMap(source, result.next, asOf));
    out(`tee-models-check: wrote ${result.next.length} model(s) to ${modelsPath}`);
  }
  return result.kept.length || result.refused.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`tee-models-check: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  });
}
