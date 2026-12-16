"""Regenerates `rotation/`: hinTS key-rotation fixtures for HieroVerifier, with the tss-hints CLI.

Three independent hints-only rosters, each with distinct node weights, stand for three successive key generations K0 -> K1 -> K2, plus a
candidate K1c that K0 authorizes but that never signs a block. Each link is the predecessor roster's aggregate
over the successor's raw 1,096-byte verification key, as hiero-consensus-node #27826 records it.
State proofs reuse the block layout of generate.py (SHA-256 root, 30- and 31-sibling standalone paths).

Writes (raw StateProof bytes, not HieroProof envelopes):
  key0.bin key1.bin key2.bin keyCandidate.bin   1,096-byte hinTS verification keys (key0 == ../hintsVk.bin)
  link01.bin link12.bin link0c.bin              1,248-byte aggregates: K0 over K1, K1 over K2, K0 over K1c
  bundle-k1.bin bundle-k2.bin                   ClprChannel + ClprMessageValue leaves (from stateProof.json)
  bundle-k2-nomsg.bin                           ClprChannel leaf only
  config-k2.bin                                 ClprLedgerConfiguration (StateValue 59) + ClprEndpointManifest (66)
  config-k2-nomanifest.bin                      ClprLedgerConfiguration only
  manifest-k1.bin manifest-k2.bin               ClprEndpointManifest only

Usage: python3 generate_rotation.py <tss launcher, e.g. tss-hints/bin/tss>   (needs JDK 25)
"""

import base64
import json
import os
import subprocess
import sys
import tempfile

import stateproof_pb as pb
from generate import (BRANCH_COUNT, CHANNEL_INDEX, FIRST_EMPTY_BRANCH, H, HINTS_VK_LEN, MESSAGE_INDEX,
                      STATE_BRANCH_INDEX, TIMESTAMP, filler, leaf, node, path_siblings, sign, state_tree)

# Values the tests assert; keep in sync with HieroRotation.t.sol / HieroConfigProof.t.sol.
CHAIN_ID = b"hiero:localnet"
SERVICE_ADDRESS = bytes.fromhex("ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d")  # the fixture channel's service_address
CONFIG_SECONDS = 1_790_000_000
CONFIG_NANOS = 7
# max_messages_per_bundle, max_message_payload_bytes, max_gas_per_message, max_queue_depth, max_sync_bytes
THROTTLES = (10, 4096, 500_000, 1000, 65_536)
ENDPOINT_IP = b"10.0.0.1"
ENDPOINT_PORT = 50211
ENDPOINT_TLS = bytes.fromhex("aa")
ENDPOINT_ACCOUNT = bytes.fromhex("07")
MANIFEST_VERSION = 1

SV_LEDGER_CONFIGURATION = 59
SV_ENDPOINT_MANIFEST = 66


def _ld(field, data):
    return pb._ld(field, data)


def _vi(field, v):
    return pb._vi(field, v)


def state_item(sv_field, value):
    """StateItem { value(3) = StateValue { sv_field = value } }."""
    return _ld(3, _ld(sv_field, value))


def config_value():
    timestamp = _vi(1, CONFIG_SECONDS) + _vi(2, CONFIG_NANOS)
    throttles = b"".join(_vi(i + 1, v) for i, v in enumerate(THROTTLES))
    return _vi(1, 1) + _ld(2, CHAIN_ID) + _ld(3, SERVICE_ADDRESS) + _ld(4, timestamp) + _ld(5, throttles)


def manifest_value():
    service_endpoint = _ld(1, ENDPOINT_IP) + _vi(2, ENDPOINT_PORT)
    endpoint = _ld(1, service_endpoint) + _ld(2, ENDPOINT_TLS) + _ld(3, ENDPOINT_ACCOUNT)
    return _vi(1, MANIFEST_VERSION) + _ld(2, SERVICE_ADDRESS) + _ld(3, endpoint)


def build_paths(leaves):
    """leaves: [(state index, StateItem bytes)]. Returns (standalone paths, block root)."""
    state_root, state_paths = state_tree({idx: leaf(item) for idx, item in leaves})
    branches = [filler("branch", i) for i in range(FIRST_EMPTY_BRANCH)] + [H(b"\x00")] * (BRANCH_COUNT - FIRST_EMPTY_BRANCH)
    branches[STATE_BRANCH_INDEX] = state_root
    block = [branches]
    while len(block[-1]) > 1:
        lv = block[-1]
        block.append([node(lv[i], lv[i + 1]) for i in range(0, len(lv), 2)])
    ts_hash = leaf(TIMESTAMP)
    block_root = node(ts_hash, block[-1][0])
    tail = path_siblings(block, STATE_BRANCH_INDEX) + [(True, ts_hash)]
    paths = [{"siblings": state_paths[idx] + tail, "next": 0xFFFFFFFF, "state_item_leaf": item}
             for idx, item in leaves]
    return paths, block_root


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "rotation")
    os.makedirs(out_dir, exist_ok=True)
    tss = sys.argv[1]

    previous = json.load(open(os.path.join(here, "stateProof.json")))
    channel_leaf = base64.b64decode(previous["paths"][0]["stateItemLeaf"])
    message_leaf = base64.b64decode(previous["paths"][1]["stateItemLeaf"])
    config_leaf = state_item(SV_LEDGER_CONFIGURATION, config_value())
    manifest_leaf = state_item(SV_ENDPOINT_MANIFEST, manifest_value())

    proofs = {
        "bundle-k1": ("k1", [(CHANNEL_INDEX, channel_leaf), (MESSAGE_INDEX, message_leaf)]),
        "bundle-k2": ("k2", [(CHANNEL_INDEX, channel_leaf), (MESSAGE_INDEX, message_leaf)]),
        "bundle-k2-nomsg": ("k2", [(CHANNEL_INDEX, channel_leaf)]),
        "config-k2": ("k2", [(CHANNEL_INDEX, config_leaf), (MESSAGE_INDEX, manifest_leaf)]),
        "config-k2-nomanifest": ("k2", [(CHANNEL_INDEX, config_leaf)]),
        "manifest-k1": ("k1", [(MESSAGE_INDEX, manifest_leaf)]),
        "manifest-k2": ("k2", [(MESSAGE_INDEX, manifest_leaf)]),
    }

    with tempfile.TemporaryDirectory() as tmp:
        rosters = {}
        # The CLI derives keys deterministically from the roster shape, so each generation gets distinct weights.
        # K0 is the default 4-node roster: the same key as generate.py's hintsVk.bin, so a channel anchored at
        # trustAnchor.bin can rotate along this chain.
        for name, weights in (("k0", None), ("k1", "1,2,3,4"), ("k2", "2,2,3,5"), ("kc", "3,1,1,1")):
            rosters[name] = os.path.join(tmp, name)
            cmd = [tss, "init", "--nodes", "4", "--hints-only", "--out", rosters[name]]
            subprocess.run(cmd + (["--weights", weights] if weights else []), check=True, capture_output=True)

        def signature(roster, message, label):
            sig = sign(tss, rosters[roster], message, os.path.join(tmp, f"{label}.json"))
            if not sig["verified"]:
                sys.exit(f"CLI did not verify its own signature for {label}")
            return bytes.fromhex(sig["signature"])

        keys = {name: signature(name, b"\x00", f"vk-{name}")[:HINTS_VK_LEN] for name in rosters}
        if len(set(keys.values())) != len(keys):
            sys.exit("rosters produced duplicate hinTS keys")
        if keys["k0"] != open(os.path.join(here, "hintsVk.bin"), "rb").read():
            sys.exit("K0 no longer matches hintsVk.bin")
        links = {
            "link01": signature("k0", keys["k1"], "link01")[HINTS_VK_LEN:],
            "link12": signature("k1", keys["k2"], "link12")[HINTS_VK_LEN:],
            "link0c": signature("k0", keys["kc"], "link0c")[HINTS_VK_LEN:],
        }
        encoded = {}
        for name, (roster, leaves) in proofs.items():
            paths, block_root = build_paths(leaves)
            sig = signature(roster, block_root, name)
            if sig[:HINTS_VK_LEN] != keys[roster]:
                sys.exit(f"{name}: roster {roster} signed under an unexpected key")
            encoded[name] = pb.encode_state_proof(paths, sig)

    for name, key in (("key0", "k0"), ("key1", "k1"), ("key2", "k2"), ("keyCandidate", "kc")):
        open(os.path.join(out_dir, f"{name}.bin"), "wb").write(keys[key])
    for name, data in list(links.items()) + list(encoded.items()):
        open(os.path.join(out_dir, f"{name}.bin"), "wb").write(data)
    print(f"wrote {len(keys) + len(links) + len(encoded)} fixtures to {out_dir}")


if __name__ == "__main__":
    main()
