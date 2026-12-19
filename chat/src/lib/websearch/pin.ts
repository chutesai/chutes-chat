/**
 * The web search's trust anchors in the bundle, kept in pins.json so the bundle check reads them as data:
 * - `measurement_keys`: the Ed25519 public keys that sign the search image's measurement documents
 *   (`chutes.tdx-measurements.v1`, chutes-vm-endpoint-gate's wire specification), as base64 of the 32 raw bytes;
 * - `endpoint_ids`: the search endpoint's id on vms.chutes.ai (canonical lower-case UUID): a listing that names any
 *   other endpoint is refused before anything is verified or sent;
 * - `machine_types`: the GCE machine types the search VMs may run on.
 * A VM verifies only when the listing is the pinned endpoint's and its quote's registers are an exact entry of a
 * document one of these keys signed, for one of these machine types.
 *
 * Images are not pinned (chutes-attest-web's `imageSha256s` is left unset): the key signs documents only for the
 * images it approves, and an image is retired by rotating the measurement key (a release pins the new key and drops
 * the old one).
 *
 * With no key and endpoint id pinned, the browser never offers the search tool, whatever the session says. The
 * operator creates the key with the VMs and the id with the endpoint, and a release pins both. Tests inject their own
 * pins (`createVmAttestor({ pins })`); chat/scripts/check-e2e-bundle.mjs fails a build that leaves out a pinned key or
 * id, or carries a test key.
 */
import pins from './pins.json'

export interface SearchPins {
  /** Ed25519 public keys of the measurement documents' signer: base64 of 32 raw bytes each. */
  measurementKeys: readonly string[]
  /** The search endpoint's id(s) on vms.chutes.ai. */
  endpointIds: readonly string[]
  /** GCE machine types the search VMs may run on. */
  machineTypes: readonly string[]
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const source = pins as { measurement_keys?: unknown; endpoint_ids?: unknown; machine_types?: unknown }

export const SEARCH_PINS: SearchPins = Object.freeze({
  measurementKeys: Object.freeze(strings(source.measurement_keys)),
  endpointIds: Object.freeze(strings(source.endpoint_ids)),
  machineTypes: Object.freeze(strings(source.machine_types)),
})

/** Whether this build can verify a search VM at all: a measurement key, an endpoint id and a machine type pinned. */
export function searchPinned(pins: SearchPins = SEARCH_PINS): boolean {
  return pins.measurementKeys.length > 0 && pins.endpointIds.length > 0 && pins.machineTypes.length > 0
}
