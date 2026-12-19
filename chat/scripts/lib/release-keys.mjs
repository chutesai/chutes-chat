// The keys a chat release is checked against, pinned in this repository (chat/release/):
//   - chat-release.pub: the ECDSA P-256 key that signs each release's asset manifest;
//   - rekor.pub: the key of the public Sigstore Rekor v1 log (rekor.sigstore.dev), as Sigstore's trusted root names it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REKOR_URL, p256PublicKey, rekorLog } from './rekor.mjs';

/** Rekor v1's log id: the sha256 of its key's DER (Sigstore trusted root, tlogs[rekor.sigstore.dev].logId). */
export const REKOR_LOG_ID = 'c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d';

const file = (name) => fileURLToPath(new URL(`../../release/${name}`, import.meta.url));

export const RELEASE_KEY_PATH = file('chat-release.pub');
export const REKOR_KEY_PATH = file('rekor.pub');

/** The release key: { key, spki, pem }. */
export const releaseKey = (path = RELEASE_KEY_PATH) => p256PublicKey(readFileSync(path));

/** The origin rekor.sigstore.dev's checkpoints name. */
export const REKOR_ORIGIN = 'rekor.sigstore.dev';

/**
 * The Rekor log: the pinned public one (read at `url` when given: a mirror), or (tests only) another key at `url`.
 */
export function pinnedRekor({ keyPath, url } = {}) {
  if (!keyPath) return rekorLog(readFileSync(REKOR_KEY_PATH), { url: url ?? REKOR_URL, logId: REKOR_LOG_ID, origin: REKOR_ORIGIN });
  return rekorLog(readFileSync(keyPath), { url: url ?? REKOR_URL });
}
