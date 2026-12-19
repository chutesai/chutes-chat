"""TEST ONLY: evidence for the Playwright harness's stub instances under the chat's test root.

The site API's stand-in for the Chutes API (its chat e2e stub) loads this module
with ``--attest-module`` (chat/e2e/e2e-backend.sh). Its instances cannot produce Intel- and NVIDIA-signed evidence, so
each evidence entry carries a ``test_attestation`` record instead: the facts the real verifier binds (chute, instance,
the browser's bucket nonce, REPORTDATA[0:32] = sha256(nonce + listed key)), signed with the test root's ECDSA P-256
key. Only the Playwright build of the chat trusts that key (chat/src/lib/e2e/test-attest.ts); a real build has no
code that reads it.

Per chute (the e2e catalog's models; chat/src/lib/e2e/models.ts maps them for the Playwright build):

    stub/model-TEE    6a4c2d8e-…  signed (and every image chute)
    stub/other-TEE    7b5d3e9f-…  no test record: the real verifier gets the stub's unsigned quote and refuses it
    stub/swapped-TEE  5c3d2e1f-…  the record binds another key than the listed one (a relay that swapped keys)

The backend caches evidence per chute and 5-minute bucket, so these are fixed per chute rather than switched.
Behaviour switches, read on every call from the JSON file named by E2E_STUB_BEHAVIOUR (the same file as the stub's
``--behaviour``), for chutes not named above:

    {"unsigned_evidence": true}   no test record: the real verifier gets the stub's structurally valid, unsigned
                                  quote and refuses it
    {"sign_other_key": true}      the record binds another key than the listed one (a relay that swapped keys)
    {"evidence_level": "strong"}  the record says VM image 1.6.0 with the bound layout
"""

from __future__ import annotations

import base64
import hashlib
import json
import os

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

TEST_ROOT_PKCS8 = b"""-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9kWveC6pey/plGyP
lJscY4yE9sXSjiee8dr2hUzTspShRANCAARa7bJGw/+9yrivMts8bEjyLM/EGjMJ
R9S5utdPXNkoUypzss2qAMyqTNgDTfCGzIkNPmUhX6snm85XmX6GVW4K
-----END PRIVATE KEY-----
"""

_KEY = serialization.load_pem_private_key(TEST_ROOT_PKCS8, password=None)


def _behaviour() -> dict:
    path = os.environ.get("E2E_STUB_BEHAVIOUR", "")
    if path and os.path.exists(path):
        try:
            with open(path) as stream:
                value = json.load(stream)
                return value if isinstance(value, dict) else {}
        except ValueError:
            return {}
    return {}


def _sign(payload: str) -> str:
    der = _KEY.sign(payload.encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return base64.b64encode(r.to_bytes(32, "big") + s.to_bytes(32, "big")).decode()


UNSIGNED_CHUTE = "7b5d3e9f-2c4a-4d6e-9fa0-1b2c3d4e5f60"
SWAPPED_KEY_CHUTE = "5c3d2e1f-0000-4000-8000-0000000000b1"


def evidence(chute_id, instance_id, nonce, e2e_pubkey):
    behaviour = dict(_behaviour())
    if chute_id == UNSIGNED_CHUTE:
        behaviour["unsigned_evidence"] = True
    elif chute_id == SWAPPED_KEY_CHUTE:
        behaviour["sign_other_key"] = True
    entry = {
        "tee_type": "tdx",
        "quote": base64.b64encode(b"\0" * 1020).decode(),
        "gpu_evidence": [],
        "workload": None,
        "gpu_evidence_raw": "[]",
        "nvswitch_evidence_raw": None,
        "instance_id": instance_id,
        "certificate": base64.b64encode(b"stub-certificate").decode(),
        "signature": None,
        "attested_body": None,
    }
    if behaviour.get("unsigned_evidence"):
        return entry
    bound_key = "another-key" if behaviour.get("sign_other_key") else e2e_pubkey
    payload = json.dumps(
        {
            "chute_id": chute_id,
            "instance_id": instance_id,
            "nonce": nonce,
            "report_data": hashlib.sha256((nonce + bound_key).encode("ascii")).hexdigest(),
            "level": behaviour.get("evidence_level", "vm"),
        },
        separators=(",", ":"),
    )
    entry["test_attestation"] = {"payload": payload, "signature": _sign(payload)}
    return entry
