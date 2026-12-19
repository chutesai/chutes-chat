// The chat release's entry in the public Sigstore Rekor log (Rekor v1, rekor.sigstore.dev): a `hashedrekord` of the
// manifest's sha256, its signature and the chat release public key, the entry `cosign sign-blob --key … --tlog-upload`
// makes. Node's crypto only.
//
// verifyEntry checks one answer of the log for one signature, against keys pinned in the repository and never against
// a key the log serves: the entry is exactly this digest, signature and release key; the signed entry timestamp (SET)
// under the log's key; the inclusion proof (RFC 9162) up to the root of a checkpoint the log signed; the UUID is the
// proof's leaf. bundleOf/verifyBundle write and read the Sigstore bundle (v0.3) cosign reads
// (`cosign verify-blob --new-bundle-format --key chat/release/chat-release.pub --bundle … manifest.json`).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

export const REKOR_URL = 'https://rekor.sigstore.dev';
export const BUNDLE_MEDIA_TYPE = 'application/vnd.dev.sigstore.bundle.v0.3+json';
const MAX_ANSWER = 1 << 20;
const MAX_PROOF = 64;
/** Seconds of clock difference tolerated between this machine and the log. */
const SKEW = 300;
const UUID = /^([0-9a-f]{16})?[0-9a-f]{64}$/;

export class RekorError extends Error {}
const need = (condition, reason) => { if (!condition) throw new RekorError(reason); };

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

function unb64(text, what) {
  need(typeof text === 'string' && text.length > 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(text) && text.length % 4 === 0, `${what}_not_base64`);
  return Buffer.from(text, 'base64');
}

function unhex(text, what, size) {
  need(typeof text === 'string' && /^(?:[0-9a-f]{2})+$/.test(text), `${what}_not_hex`);
  const raw = Buffer.from(text, 'hex');
  need(size === undefined || raw.length === size, `${what}_size`);
  return raw;
}

/** Compact JSON with sorted keys: Rekor's form of an entry body and of the SET payload. */
export function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canon(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// --- keys ------------------------------------------------------------------------------------------------------------

/** An ECDSA P-256 public key from PEM: { key, spki (DER), pem }. */
export function p256PublicKey(pem) {
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new RekorError('public_key_unreadable');
  }
  need(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1', 'public_key_not_ecdsa_p256');
  return { key, spki: key.export({ type: 'spki', format: 'der' }), pem: Buffer.from(pem) };
}

/**
 * The Rekor v1 log a verifier trusts: its public key (PEM) and log id (sha256 of the key's DER), the URL it is read at,
 * and the origin its checkpoints name (`<origin> - <tree id>`; the URL's host unless given, so a mirror of the public log
 * keeps the public log's origin).
 */
export function rekorLog(pem, { url = REKOR_URL, logId, origin } = {}) {
  const { key, spki } = p256PublicKey(pem);
  const id = sha256(spki).toString('hex');
  need(logId === undefined || logId === id, 'rekor_key_is_not_the_pinned_log');
  return { key, logId: id, url: url.replace(/\/+$/, ''), origin: origin ?? new URL(url).host };
}

const ecdsaOk = (key, message, signature) => {
  try {
    return cryptoVerify('sha256', message, { key, dsaEncoding: 'der' }, signature);
  } catch {
    return false;
  }
};

/** Signs `artifact` (ECDSA P-256, SHA-256, DER) with the private key in `pem`; returns the signature. */
export function signArtifact(privatePem, artifact) {
  const key = createPrivateKey(privatePem);
  need(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1', 'private_key_not_ecdsa_p256');
  return cryptoSign('sha256', artifact, { key, dsaEncoding: 'der' });
}

export function verifyArtifactSignature(release, artifact, signature) {
  need(ecdsaOk(release.key, artifact, signature), 'signature_not_the_release_keys');
}

// --- the entry -------------------------------------------------------------------------------------------------------

/** The hashedrekord v0.0.1 entry for the artifact's sha256, its signature (DER) and the release public key (PEM). */
export function proposedEntry(artifactSha256, signature, releasePem) {
  return {
    apiVersion: '0.0.1',
    kind: 'hashedrekord',
    spec: {
      data: { hash: { algorithm: 'sha256', value: Buffer.from(artifactSha256).toString('hex') } },
      signature: { content: b64(signature), publicKey: { content: b64(releasePem) } },
    },
  };
}

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

/**
 * A logged body: a hashedrekord of `artifactSha256` signed under the release key. Returns its signature. With
 * `signature`, it must be exactly that one.
 */
export function checkBody(body, artifactSha256, release, signature) {
  let value;
  try {
    value = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw new RekorError('entry_body_not_json');
  }
  need(exactKeys(value, ['apiVersion', 'kind', 'spec']), 'entry_body_shape');
  need(value.kind === 'hashedrekord' && value.apiVersion === '0.0.1', 'entry_not_hashedrekord_0_0_1');
  const { spec } = value;
  need(exactKeys(spec, ['data', 'signature']), 'entry_spec_shape');
  need(exactKeys(spec.data, ['hash']) && exactKeys(spec.data.hash, ['algorithm', 'value']), 'entry_data_shape');
  need(spec.data.hash.algorithm === 'sha256' && spec.data.hash.value === Buffer.from(artifactSha256).toString('hex'), 'entry_is_another_artifact');
  need(exactKeys(spec.signature, ['content', 'publicKey']) && exactKeys(spec.signature.publicKey, ['content']), 'entry_signature_shape');
  const logged = unb64(spec.signature.content, 'entry_signature');
  need(signature === undefined || logged.equals(Buffer.from(signature)), 'entry_is_another_signature');
  let spki;
  try {
    spki = p256PublicKey(unb64(spec.signature.publicKey.content, 'entry_public_key')).spki;
  } catch {
    throw new RekorError('entry_is_another_key');
  }
  need(spki.equals(release.spki), 'entry_is_another_key');
  return logged;
}

// --- the log's proofs ------------------------------------------------------------------------------------------------

export const leafHash = (body) => sha256(Buffer.concat([Buffer.from([0]), Buffer.from(body)]));
const nodeHash = (left, right) => sha256(Buffer.concat([Buffer.from([1]), left, right]));

/** RFC 9162 2.1.3.2: the root an inclusion proof of `leaf` at `index` in a tree of `size` leaves leads to. */
export function rootFromInclusionProof(index, size, leaf, proof) {
  need(Number.isSafeInteger(index) && Number.isSafeInteger(size) && index >= 0 && index < size, 'inclusion_index_outside_tree');
  need(proof.length <= MAX_PROOF, 'inclusion_proof_too_long');
  // BigInt: tree sizes pass 2^31, where JavaScript's bit operators would wrap.
  let fn = BigInt(index), sn = BigInt(size - 1), r = leaf;
  for (const p of proof) {
    need(sn !== 0n, 'inclusion_proof_too_long');
    if ((fn & 1n) === 1n || fn === sn) {
      r = nodeHash(p, r);
      if ((fn & 1n) === 0n) {
        while ((fn & 1n) === 0n && fn !== 0n) { fn >>= 1n; sn >>= 1n; }
      }
    } else {
      r = nodeHash(r, p);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  need(sn === 0n, 'inclusion_proof_too_short');
  return r;
}

/** A signed note: `<origin>\n<size>\n<root b64>\n[other lines]\n\n— <name> <b64(key hint || signature)>\n…`. */
export function parseCheckpoint(text) {
  need(typeof text === 'string' && text.includes('\n\n') && text.length < 65536, 'checkpoint_not_a_note');
  const split = text.indexOf('\n\n');
  const body = text.slice(0, split);
  const lines = body.split('\n');
  need(lines.length >= 3 && /^[1-9][0-9]{0,19}$/.test(lines[1]), 'checkpoint_body');
  const signatures = [];
  for (const line of text.slice(split + 2).split('\n')) {
    if (!line) continue;
    const match = /^— ([^ ]+) ([A-Za-z0-9+/=]+)$/.exec(line);
    need(match !== null, 'checkpoint_signature_line');
    const raw = unb64(match[2], 'checkpoint_signature');
    need(raw.length > 4, 'checkpoint_signature');
    signatures.push({ name: match[1], hint: raw.subarray(0, 4), signature: raw.subarray(4) });
  }
  return { signed: Buffer.from(`${body}\n`, 'utf8'), origin: lines[0], size: lines[1], root: unb64(lines[2], 'checkpoint_root'), signatures };
}

/** The checkpoint is signed by the log (its origin name, the key hint = the log id's first four bytes, its key). */
export function verifyCheckpoint(text, log) {
  const { signed, origin, size, root, signatures } = parseCheckpoint(text);
  const match = new RegExp(`^${log.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} - ([0-9]{1,20})$`).exec(origin);
  need(match !== null, 'checkpoint_origin_is_not_the_log');
  const hint = Buffer.from(log.logId, 'hex').subarray(0, 4);
  const mine = signatures.filter((s) => s.name === log.origin && s.hint.equals(hint));
  need(mine.length === 1, 'checkpoint_not_signed_by_the_log');
  need(ecdsaOk(log.key, signed, mine[0].signature), 'checkpoint_signature_invalid');
  return { treeId: match[1], size, root };
}

const setPayload = (bodyB64, integratedTime, logIndex, logIdHex) =>
  Buffer.from(canon({ body: bodyB64, integratedTime, logID: logIdHex, logIndex }), 'utf8');

/** One log answer (`{uuid: entry}`) -> [uuid, entry]. */
export function entryOfAnswer(answer) {
  need(answer && typeof answer === 'object' && !Array.isArray(answer) && Object.keys(answer).length === 1, 'answer_shape');
  const [[uuid, entry]] = Object.entries(answer);
  need(UUID.test(uuid), 'answer_uuid');
  need(entry && typeof entry === 'object' && ['body', 'integratedTime', 'logID', 'logIndex', 'verification'].every((k) => k in entry), 'answer_entry_shape');
  return [uuid, entry];
}

/**
 * One log answer for the release's signature of the artifact: the body is this artifact, signature and key; the SET
 * and the inclusion proof up to a checkpoint the log signed; the UUID is the proof's leaf (and tree). Without
 * `requireProof` (the upload's own answer) a missing inclusion proof is allowed. Returns a summary.
 */
export function verifyEntry(uuid, entry, { artifactSha256, signature, release, log, now = Date.now() / 1000, requireProof = true }) {
  const bodyB64 = entry.body;
  const body = unb64(bodyB64, 'entry_body');
  need(b64(body) === bodyB64, 'entry_body_not_canonical_base64');
  const logged = checkBody(body, artifactSha256, release, signature);
  const { logID: logIdHex, logIndex, integratedTime } = entry;
  unhex(logIdHex, 'log_id', 32);
  need(logIdHex === log.logId, 'entry_is_in_another_log');
  need(Number.isSafeInteger(logIndex) && logIndex >= 0 && Number.isSafeInteger(integratedTime) && integratedTime > 0, 'entry_numbers');
  need(integratedTime <= now + SKEW, 'entry_time_in_the_future');
  const { verification } = entry;
  need(verification && typeof verification === 'object' && 'signedEntryTimestamp' in verification, 'entry_verification_missing');
  need(ecdsaOk(log.key, setPayload(bodyB64, integratedTime, logIndex, logIdHex), unb64(verification.signedEntryTimestamp, 'set')), 'set_signature_invalid');
  const leaf = leafHash(body);
  need(uuid.slice(-64) === leaf.toString('hex'), 'uuid_is_another_leaf');
  const summary = { uuid, logIndex, integratedTime, logId: logIdHex, signature: logged, treeId: null, treeIndex: null, treeSize: null, rootHash: null };
  if (!('inclusionProof' in verification)) {
    need(!requireProof, 'entry_has_no_inclusion_proof');
    return summary;
  }
  const proof = verification.inclusionProof;
  need(proof && typeof proof === 'object' && ['checkpoint', 'hashes', 'logIndex', 'rootHash', 'treeSize'].every((k) => k in proof), 'inclusion_proof_shape');
  need(Number.isSafeInteger(proof.logIndex) && Number.isSafeInteger(proof.treeSize) && Array.isArray(proof.hashes), 'inclusion_proof_numbers');
  const root = rootFromInclusionProof(proof.logIndex, proof.treeSize, leaf, proof.hashes.map((h) => unhex(h, 'inclusion_hash', 32)));
  need(root.equals(unhex(proof.rootHash, 'inclusion_root', 32)), 'inclusion_proof_does_not_reach_its_root');
  const checkpoint = verifyCheckpoint(proof.checkpoint, log);
  need(checkpoint.size === String(proof.treeSize) && checkpoint.root.equals(root), 'checkpoint_is_another_tree');
  need(proof.logIndex <= logIndex, 'inclusion_index_after_log_index');
  need(uuid.length === 64 || BigInt(`0x${uuid.slice(0, 16)}`) === BigInt(checkpoint.treeId), 'uuid_is_another_tree');
  return { ...summary, treeId: checkpoint.treeId, treeIndex: proof.logIndex, treeSize: proof.treeSize, rootHash: root.toString('hex') };
}

// --- the Sigstore bundle ---------------------------------------------------------------------------------------------

/** The Sigstore bundle (v0.3) of one logged signature, from a log answer with an inclusion proof. */
export function bundleOf(entry, artifactSha256, signature, release) {
  const proof = entry.verification.inclusionProof;
  return {
    mediaType: BUNDLE_MEDIA_TYPE,
    verificationMaterial: {
      publicKey: { hint: b64(sha256(release.spki)) },
      tlogEntries: [{
        logIndex: String(entry.logIndex),
        logId: { keyId: b64(Buffer.from(entry.logID, 'hex')) },
        kindVersion: { kind: 'hashedrekord', version: '0.0.1' },
        integratedTime: String(entry.integratedTime),
        inclusionPromise: { signedEntryTimestamp: entry.verification.signedEntryTimestamp },
        inclusionProof: {
          logIndex: String(proof.logIndex),
          rootHash: b64(Buffer.from(proof.rootHash, 'hex')),
          treeSize: String(proof.treeSize),
          hashes: proof.hashes.map((h) => b64(Buffer.from(h, 'hex'))),
          checkpoint: { envelope: proof.checkpoint },
        },
        canonicalizedBody: entry.body,
      }],
    },
    messageSignature: {
      messageDigest: { algorithm: 'SHA2_256', digest: b64(artifactSha256) },
      signature: b64(signature),
    },
  };
}

const number = (value, what) => {
  need(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value), what);
  return Number(value);
};

/** A bundle's one tlog entry in the log's answer form -> [uuid (leaf hash), entry]; verifyEntry checks every field. */
export function entryOfBundle(bundle) {
  need(bundle && typeof bundle === 'object' && bundle.mediaType === BUNDLE_MEDIA_TYPE, 'bundle_media_type');
  const material = bundle.verificationMaterial;
  need(material && Array.isArray(material.tlogEntries) && material.tlogEntries.length === 1
    && !('certificate' in material) && !('x509CertificateChain' in material), 'bundle_material');
  const t = material.tlogEntries[0];
  need(t.kindVersion?.kind === 'hashedrekord' && t.kindVersion?.version === '0.0.1', 'bundle_kind');
  const proof = t.inclusionProof ?? {};
  const body = unb64(t.canonicalizedBody, 'bundle_body');
  return [leafHash(body).toString('hex'), {
    body: t.canonicalizedBody,
    integratedTime: number(t.integratedTime, 'bundle_integrated_time'),
    logID: unb64(t.logId?.keyId, 'bundle_log_id').toString('hex'),
    logIndex: number(t.logIndex, 'bundle_log_index'),
    verification: {
      signedEntryTimestamp: t.inclusionPromise?.signedEntryTimestamp,
      inclusionProof: {
        checkpoint: proof.checkpoint?.envelope,
        hashes: (proof.hashes ?? []).map((h) => unb64(h, 'bundle_proof_hash').toString('hex')),
        logIndex: number(proof.logIndex, 'bundle_proof_index'),
        rootHash: unb64(proof.rootHash, 'bundle_proof_root').toString('hex'),
        treeSize: number(proof.treeSize, 'bundle_proof_size'),
      },
    },
  }];
}

/**
 * A bundle for `artifact` under the release key: its message signature verifies over the artifact, and its entry
 * (verifyEntry) is that digest, signature and key in the log. Returns verifyEntry's summary.
 */
export function verifyBundle(bundle, artifact, { release, log, now }) {
  const digest = sha256(artifact);
  const message = bundle?.messageSignature;
  need(message && message.messageDigest?.algorithm === 'SHA2_256' && message.messageDigest?.digest === b64(digest), 'bundle_is_another_artifact');
  const signature = unb64(message.signature, 'bundle_signature');
  verifyArtifactSignature(release, artifact, signature);
  const hint = bundle.verificationMaterial?.publicKey?.hint;
  need(hint === undefined || hint === b64(sha256(release.spki)), 'bundle_names_another_key');
  const [uuid, entry] = entryOfBundle(bundle);
  return verifyEntry(uuid, entry, { artifactSha256: digest, signature, release, log, now });
}

// --- the network -----------------------------------------------------------------------------------------------------

const USER_AGENT = 'chutes-chat-release/1';

/** { status, headers, bytes } of one request; retried on a network error, 429 and 5xx. */
export async function http(method, url, body, { retries = 4, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method,
        redirect: 'error',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : canon(body),
        signal: AbortSignal.timeout(30_000),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      need(bytes.length <= MAX_ANSWER, 'rekor_answer_too_large');
      if (![429, 500, 502, 503, 504].includes(response.status)) return { status: response.status, headers: response.headers, bytes };
      last = `HTTP ${response.status}`;
    } catch (error) {
      if (error instanceof RekorError) throw error;
      last = error?.name ?? 'error';
    }
    if (attempt + 1 < retries) await sleep(2 ** (attempt + 1) * 1000);
  }
  throw new RekorError(`rekor_unreachable (${method} ${url}: ${last})`);
}

function answerOf({ status, bytes }, what) {
  need(status === 200 || status === 201, `${what}_http_${status}`);
  let answer;
  try {
    answer = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RekorError(`${what}_not_json`);
  }
  entryOfAnswer(answer);
  return answer;
}

export async function fetchByUuid(log, uuid, options) {
  need(UUID.test(uuid ?? ''), 'uuid_shape');
  return answerOf(await http('GET', `${log.url}/api/v1/log/entries/${uuid}`, undefined, options), 'get_uuid');
}

export async function fetchByIndex(log, index, options) {
  need(Number.isSafeInteger(index) && index >= 0, 'log_index_shape');
  return answerOf(await http('GET', `${log.url}/api/v1/log/entries?logIndex=${index}`, undefined, options), 'get_index');
}

/** The UUIDs Rekor's search index answers for one query (`{ hash }` or `{ publicKey }`). */
async function searchIndex(log, query, options) {
  const answer = await http('POST', `${log.url}/api/v1/index/retrieve`, query, options);
  need(answer.status === 200, `search_http_${answer.status}`);
  let uuids;
  try {
    uuids = JSON.parse(answer.bytes.toString('utf8'));
  } catch {
    throw new RekorError('search_not_json');
  }
  need(Array.isArray(uuids) && uuids.every((u) => typeof u === 'string' && UUID.test(u)), 'search_answer_shape');
  return uuids;
}

/**
 * The UUIDs of the entries for an artifact sha256 under the release key: Rekor's search by the hash and by the key,
 * intersected here. Anyone can log the hash under a key of their own, but only the release key's holder can add an entry
 * under it (the log checks the signature), so entries of other keys can neither hide nor stand in for a release.
 */
export async function searchReleases(log, artifactSha256, release, options) {
  const [byHash, byKey] = await Promise.all([
    searchIndex(log, { hash: `sha256:${Buffer.from(artifactSha256).toString('hex')}` }, options),
    searchIndex(log, { publicKey: { format: 'x509', content: b64(release.pem) } }, options),
  ]);
  const mine = new Set(byKey.map((uuid) => uuid.slice(-64)));
  return [...new Set(byHash.filter((uuid) => mine.has(uuid.slice(-64))))];
}

/**
 * The log's entries for `artifact` under the release key (searchReleases), each fetched and verified
 * (verifyEntry, and the signature over the artifact), earliest first. Entries that do not verify are listed in `refused`
 * with the reason.
 */
export async function findLogged(log, artifact, release, options) {
  const digest = sha256(artifact);
  const found = [], refused = [];
  for (const uuid of await searchReleases(log, digest, release, options)) {
    try {
      const [answered, entry] = entryOfAnswer(await fetchByUuid(log, uuid, options));
      const summary = verifyEntry(answered, entry, { artifactSha256: digest, release, log });
      verifyArtifactSignature(release, artifact, summary.signature);
      found.push({ ...summary, entry });
    } catch (error) {
      refused.push(`${uuid.slice(-16)}: ${error.message}`);
    }
  }
  found.sort((a, b) => a.integratedTime - b.integratedTime || a.logIndex - b.logIndex);
  return { found, refused };
}

/**
 * POSTs one entry; a 409 (this exact entry is already in the log: a retry whose first answer was lost) is answered by the
 * existing entry. Returns [answer, alreadyLogged]. A new run signs anew (ECDSA signatures differ each time), so it makes
 * a new entry.
 */
export async function upload(log, proposed, options) {
  const response = await http('POST', `${log.url}/api/v1/log/entries`, proposed, options);
  if (response.status === 409) {
    const match = /\/api\/v1\/log\/entries\/(([0-9a-f]{16})?[0-9a-f]{64})$/.exec(response.headers.get('location') ?? '');
    need(match !== null, 'upload_conflict_without_location');
    return [await fetchByUuid(log, match[1], options), true];
  }
  return [answerOf(response, 'upload'), false];
}

// --- a local log for dry runs and tests ------------------------------------------------------------------------------

function mth(leaves) {
  if (leaves.length === 1) return leaves[0];
  const k = 2 ** Math.floor(Math.log2(leaves.length - 1));
  return nodeHash(mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

function auditPath(m, leaves) {
  if (leaves.length === 1) return [];
  const k = 2 ** Math.floor(Math.log2(leaves.length - 1));
  if (m < k) return [...auditPath(m, leaves.slice(0, k)), mth(leaves.slice(k))];
  return [...auditPath(m - k, leaves.slice(k)), mth(leaves.slice(0, k))];
}

/**
 * A local log that answers as Rekor v1 does (a global index offset from the tree index, 80-hex UUIDs, hex proofs, a
 * signed-note checkpoint, a fresh SET in every answer) under a throwaway ECDSA P-256 key that exists only in this
 * process: what the release step's dry run logs in. Nothing it signs verifies under the pinned Rekor key.
 */
export class LocalLog {
  constructor({ origin = 'local-rekor.invalid', filler = 5, offset = 1000 } = {}) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    this.publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    this.log = rekorLog(this.publicPem, { url: `https://${origin}` });
    this.origin = origin;
    this.offset = offset;
    this.treeId = BigInt(`0x${randomBytes(8).toString('hex')}`) & 0x3fffffffffffffffn || 1n;
    this.leaves = Array.from({ length: filler }, () => sha256(randomBytes(32)));
    this.entries = [];
  }

  sign(message) {
    return cryptoSign('sha256', message, { key: this.privateKey, dsaEncoding: 'der' });
  }

  checkpoint(size, root) {
    const text = `${this.origin} - ${this.treeId}\n${size}\n${b64(root)}\n`;
    const hint = Buffer.from(this.log.logId, 'hex').subarray(0, 4);
    return `${text}\n— ${this.origin} ${b64(Buffer.concat([hint, this.sign(Buffer.from(text, 'utf8'))]))}\n`;
  }

  /** Adds an entry; returns its number. */
  add(proposed, integratedTime = Math.floor(Date.now() / 1000)) {
    const body = Buffer.from(canon(proposed), 'utf8');
    const local = this.leaves.length;
    this.leaves.push(leafHash(body));
    this.entries.push({ local, body, integratedTime });
    return this.entries.length - 1;
  }

  /** Entry n's answer with its inclusion proof in the tree of the first `size` leaves (default: all). */
  answer(n, size) {
    const { local, body, integratedTime } = this.entries[n];
    const leaves = this.leaves.slice(0, size ?? this.leaves.length);
    const root = mth(leaves);
    const bodyB64 = b64(body);
    const logIndex = this.offset + local;
    const uuid = `${this.treeId.toString(16).padStart(16, '0')}${leafHash(body).toString('hex')}`;
    return {
      [uuid]: {
        body: bodyB64,
        integratedTime,
        logID: this.log.logId,
        logIndex,
        verification: {
          inclusionProof: {
            checkpoint: this.checkpoint(leaves.length, root),
            hashes: auditPath(local, leaves).map((h) => h.toString('hex')),
            logIndex: local,
            rootHash: root.toString('hex'),
            treeSize: leaves.length,
          },
          signedEntryTimestamp: b64(this.sign(setPayload(bodyB64, integratedTime, logIndex, this.log.logId))),
        },
      },
    };
  }
}
