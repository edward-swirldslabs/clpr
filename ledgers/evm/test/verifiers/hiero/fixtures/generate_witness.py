"""Regenerates `witness/`: hinTS block-signing witnesses (hiero-consensus-node #28083 / #28085), with the tss-hints CLI.

Extends the `rotation/` chain K0 -> K1 -> K2 with two more generations, K3 and K4, so a channel can catch up in
several bundles. K0, K1, K2 and the candidate K1c are re-derived from the same roster shapes as
generate_rotation.py (the CLI derives keys deterministically from them) and must match `rotation/key*.bin`.

A witness is the smallest proof that a key signed a block: the block root's left child is the timestamp leaf,
so root = H(0x02 || H(0x00 || timestamp) || sibling), and the key's aggregate signs that root. The timestamps are
historical (2020-2023), older than every state proof in `rotation/`.

Writes:
  key3.bin key4.bin                    1,096-byte hinTS verification keys (K3 weights 2,1,2,1; K4 weights 1,3,1,2)
  link23.bin link34.bin                1,248-byte aggregates: K2 over K3, K3 over K4
  w1-* w2-* w3-*                       witnesses signed by K1, K2, K3 with full weight
  w3third-*                            K3 witness signed by nodes 1 and 3 only: weight 2 of 6, exactly one third
    each as <name>-timestamp.bin (Timestamp.PROTOBUF bytes), -sibling.bin (32 B), -signature.bin (1,248 B)
  bundle-k4.bin                        ClprChannel + ClprMessageValue leaves (from stateProof.json) signed by K4

Usage: python3 generate_witness.py <tss launcher, e.g. tss-hints/bin/tss>   (needs a JDK)
"""

import base64
import json
import os
import subprocess
import sys
import tempfile

import stateproof_pb as pb
from generate import CHANNEL_INDEX, HINTS_VK_LEN, MESSAGE_INDEX, filler, leaf, node, sign
from generate_rotation import build_paths

ROSTERS = (("k0", None), ("k1", "1,2,3,4"), ("k2", "2,2,3,5"), ("kc", "3,1,1,1"), ("k3", "2,1,2,1"), ("k4", "1,3,1,2"))
ROTATION_KEYS = {"k0": "key0", "k1": "key1", "k2": "key2", "kc": "keyCandidate"}

# name: (signing roster, timestamp seconds, timestamp nanos, signers or None for all)
WITNESSES = {
    "w1": ("k1", 1_600_000_000, 5, None),
    "w2": ("k2", 1_650_000_000, 0, None),
    "w3": ("k3", 1_700_000_000, 123_456_789, None),
    "w3third": ("k3", 1_700_000_000, 123_456_789, "1,3"),
}


def timestamp(seconds, nanos):
    """google.protobuf.Timestamp, encoded as Timestamp.PROTOBUF does: zero fields omitted."""
    out = pb._vi(1, seconds) if seconds else b""
    return out + (pb._vi(2, nanos) if nanos else b"")


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "witness")
    os.makedirs(out_dir, exist_ok=True)
    tss = sys.argv[1]

    previous = json.load(open(os.path.join(here, "stateProof.json")))
    channel_leaf = base64.b64decode(previous["paths"][0]["stateItemLeaf"])
    message_leaf = base64.b64decode(previous["paths"][1]["stateItemLeaf"])

    out = {}
    with tempfile.TemporaryDirectory() as tmp:
        rosters = {}
        for name, weights in ROSTERS:
            rosters[name] = os.path.join(tmp, name)
            cmd = [tss, "init", "--nodes", "4", "--hints-only", "--out", rosters[name]]
            subprocess.run(cmd + (["--weights", weights] if weights else []), check=True, capture_output=True)

        def signature(roster, message, label, signers=None):
            sig = sign(tss, rosters[roster], message, os.path.join(tmp, f"{label}.json"), signers)
            if signers is None and not sig["verified"]:
                sys.exit(f"CLI did not verify its own signature for {label}")
            return bytes.fromhex(sig["signature"])

        keys = {name: signature(name, b"\x00", f"vk-{name}")[:HINTS_VK_LEN] for name, _ in ROSTERS}
        if len(set(keys.values())) != len(keys):
            sys.exit("rosters produced duplicate hinTS keys")
        for name, fixture in ROTATION_KEYS.items():
            if keys[name] != open(os.path.join(here, "rotation", f"{fixture}.bin"), "rb").read():
                sys.exit(f"{name} no longer matches rotation/{fixture}.bin")

        out["key3"] = keys["k3"]
        out["key4"] = keys["k4"]
        out["link23"] = signature("k2", keys["k3"], "link23")[HINTS_VK_LEN:]
        out["link34"] = signature("k3", keys["k4"], "link34")[HINTS_VK_LEN:]

        for i, (name, (roster, seconds, nanos, signers)) in enumerate(WITNESSES.items()):
            ts = timestamp(seconds, nanos)
            sibling = filler("witness", i)
            root = node(leaf(ts), sibling)
            sig = signature(roster, root, name, signers)
            if sig[:HINTS_VK_LEN] != keys[roster]:
                sys.exit(f"{name}: roster {roster} signed under an unexpected key")
            out[f"{name}-timestamp"] = ts
            out[f"{name}-sibling"] = sibling
            out[f"{name}-signature"] = sig[HINTS_VK_LEN:]

        paths, block_root = build_paths([(CHANNEL_INDEX, channel_leaf), (MESSAGE_INDEX, message_leaf)])
        sig = signature("k4", block_root, "bundle-k4")
        if sig[:HINTS_VK_LEN] != keys["k4"]:
            sys.exit("bundle-k4: roster k4 signed under an unexpected key")
        out["bundle-k4"] = pb.encode_state_proof(paths, sig)

    for name, data in out.items():
        open(os.path.join(out_dir, f"{name}.bin"), "wb").write(data)
    print(f"wrote {len(out)} fixtures to {out_dir}")


if __name__ == "__main__":
    main()
