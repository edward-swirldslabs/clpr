"""Regenerates this directory's Hiero TSS fixtures with the tss-hints CLI (hiero-cryptography 3.23.0).

Re-proves the ClprChannel and ClprMessageValue leaves already in `stateProof.json` under a SHA-256 block root
laid out as the consensus node lays it out:
  blockRoot = H(0x02 || H(0x00 || timestamp) || R), R a perfect tree over 16 branch roots,
  branch 3 (index 2) = state root, branches 9..16 = H(0x00).
The state tree is shaped like the mainnet virtual map (STATE_LEAVES leaves, between 2^25 and 2^26, so leaves sit at
depths 25 and 26): the channel leaf is at depth 25 and the message leaf at depth 26, so their paths carry 30 and 31
siblings (state levels + 4 branch levels + timestamp). Only the two leaf paths are computed; every subtree off them is
a deterministic filler hash. The CLI derives the 4-node roster's keys deterministically, so hintsVk.bin is stable.

Writes:
  stateProof.bin                 StateProof, block signature hintsVk (1,096 B) || hintsSig (1,248 B)
  stateProof-belowThreshold.bin  same paths, signed by 1 of 4 equal-weight nodes (weight 1/4)
  stateProof.json                stateProof.bin decoded
  hintsVk.bin                    hintsVk, the HieroVerifier constructor's pinned key
  trustAnchor.bin                keccak256(hintsVk), the channel trust anchor

Usage: python3 generate.py <tss launcher, e.g. tss-hints/bin/tss>   (needs JDK 25 and Foundry's `cast`)
"""

import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile

import stateproof_pb as pb

# Virtual-map leaf count: leaves occupy paths [STATE_LEAVES - 1, 2 * STATE_LEAVES - 2] (root = path 0, children of
# path p are 2p + 1 and 2p + 2), so the leaves sit at depths 25 and 26.
STATE_LEAVES = 50_000_000
STATE_BRANCH_INDEX = 2
BRANCH_COUNT = 16
FIRST_EMPTY_BRANCH = 8
# Virtual-map paths of the two leaves: depth 25 and depth 26, diverging at the top level.
CHANNEL_INDEX = 60_000_000
MESSAGE_INDEX = 70_000_000
HINTS_VK_LEN = 1096
# google.protobuf.Timestamp { seconds = 1_790_000_000, nanos = 1 }
TIMESTAMP = bytes.fromhex("0880c3c6d506") + bytes.fromhex("1001")


def H(*parts):
    return hashlib.sha256(b"".join(parts)).digest()


def leaf(b):
    return H(b"\x00", b)


def node(left, right):
    return H(b"\x02", left, right)


def filler(label, i):
    return H(b"v2-fixture", label.encode(), i.to_bytes(4, "big"))


def _is_ancestor(p, q):
    while q > p:
        q = (q - 1) // 2
    return q == p


def state_tree(leaves):
    """Sparse virtual map: {leaf path: leaf hash}. Every subtree holding none of them is a filler hash.

    Returns (state root, {leaf path: [(is_left, sibling)] from leaf to root})."""
    for p in leaves:
        if not STATE_LEAVES - 1 <= p <= 2 * STATE_LEAVES - 2:
            sys.exit(f"path {p} is not a leaf of a {STATE_LEAVES}-leaf virtual map")

    def hash_at(p):
        if p in leaves:
            return leaves[p]
        if not any(_is_ancestor(p, q) for q in leaves):
            return filler("state", p)
        return node(hash_at(2 * p + 1), hash_at(2 * p + 2))

    paths = {}
    for q in leaves:
        out, p = [], q
        while p > 0:
            sib = p + 1 if p % 2 else p - 1
            out.append((sib % 2 == 1, hash_at(sib)))
            p = (p - 1) // 2
        paths[q] = out
    return hash_at(0), paths


def path_siblings(levels, index):
    """(is_left, hash) pairs from leaf to root of a perfect tree."""
    out = []
    for level in levels[:-1]:
        sib = index ^ 1
        out.append((sib < index, level[sib]))
        index >>= 1
    return out


def sign(tss, roster, message, out, signers=None):
    cmd = [tss, "sign", "--roster", roster, "--message", message.hex(), "--out", out]
    if signers:
        cmd += ["--signers", signers]
    subprocess.run(cmd, check=True, capture_output=True)
    return json.load(open(out))


def to_json(paths, signature):
    return {
        "paths": [
            {"siblings": [({"isLeft": True} if is_left else {}) | {"hash": base64.b64encode(h).decode()}
                          for is_left, h in p["siblings"]],
             "nextPathIndex": p["next"],
             "stateItemLeaf": base64.b64encode(p["state_item_leaf"]).decode()}
            for p in paths
        ],
        "signedBlockProof": {"blockSignature": base64.b64encode(signature).decode()},
    }


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    tss = sys.argv[1]
    previous = json.load(open(os.path.join(here, "stateProof.json")))
    channel_leaf = base64.b64decode(previous["paths"][0]["stateItemLeaf"])
    message_leaf = base64.b64decode(previous["paths"][1]["stateItemLeaf"])

    state_root, state_paths = state_tree({CHANNEL_INDEX: leaf(channel_leaf), MESSAGE_INDEX: leaf(message_leaf)})
    branches = [filler("branch", i) for i in range(FIRST_EMPTY_BRANCH)] + [H(b"\x00")] * (BRANCH_COUNT - FIRST_EMPTY_BRANCH)
    branches[STATE_BRANCH_INDEX] = state_root
    block = [branches]
    while len(block[-1]) > 1:
        lv = block[-1]
        block.append([node(lv[i], lv[i + 1]) for i in range(0, len(lv), 2)])
    ts_hash = leaf(TIMESTAMP)
    block_root = node(ts_hash, block[-1][0])

    tail = path_siblings(block, STATE_BRANCH_INDEX) + [(True, ts_hash)]
    paths = [
        {"siblings": state_paths[idx] + tail, "next": 0xFFFFFFFF, "state_item_leaf": lf}
        for idx, lf in ((CHANNEL_INDEX, channel_leaf), (MESSAGE_INDEX, message_leaf))
    ]

    with tempfile.TemporaryDirectory() as tmp:
        roster = os.path.join(tmp, "roster")
        subprocess.run([tss, "init", "--nodes", "4", "--out", roster], check=True, capture_output=True)
        sig = sign(tss, roster, block_root, os.path.join(tmp, "signature.json"))
        if not sig["verified"]:
            sys.exit("CLI did not verify its own signature")
        signature = bytes.fromhex(sig["signature"])

        # The CLI's verifier folds all paths into one root, while CLPR re-roots each leaf path on its own,
        # so each path is checked by the CLI as a single-path proof.
        single = os.path.join(tmp, "single-path.bin")
        for p in paths:
            open(single, "wb").write(pb.encode_state_proof([p], signature))
            check = subprocess.run([tss, "verify-proof", "--proof", single, "--roster", roster],
                                   capture_output=True, text=True)
            if check.returncode != 0 or block_root.hex() not in check.stdout:
                sys.exit("tss verify-proof rejected a generated path")

        below = sign(tss, roster, block_root, os.path.join(tmp, "signature-below.json"), signers="0")
        if below["verified"]:
            sys.exit("CLI accepted a 1-of-4 signature")

    open(os.path.join(here, "stateProof.bin"), "wb").write(pb.encode_state_proof(paths, signature))
    open(os.path.join(here, "stateProof-belowThreshold.bin"), "wb").write(
        pb.encode_state_proof(paths, bytes.fromhex(below["signature"])))
    json.dump(to_json(paths, signature), open(os.path.join(here, "stateProof.json"), "w"), indent=2)
    open(os.path.join(here, "hintsVk.bin"), "wb").write(signature[:HINTS_VK_LEN])
    vk_hash = subprocess.run(["cast", "keccak", "0x" + signature[:HINTS_VK_LEN].hex()],
                             check=True, capture_output=True, text=True).stdout.strip()
    open(os.path.join(here, "trustAnchor.bin"), "wb").write(bytes.fromhex(vk_hash[2:]))
    print(f"blockRoot {block_root.hex()}  pinned key hash {vk_hash}")


if __name__ == "__main__":
    main()
