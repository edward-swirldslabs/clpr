"""Regenerates `signer-sets/`: one hinTS key's block signatures from eleven different signer sets, with the tss-hints CLI.

Each signature covers the block root of `stateProof.bin`'s first path, so a test splices `signer-sets/hintsVk.bin` and one
`signer-sets/sig-NN.bin` over the 2,344-byte block signature that closes `stateProof.bin` and gets a valid state proof under
that key. The roster has six equal-weight nodes and every set holds four or more, more than half the weight, so each
signature carries its own aggPk || aggWeight: eleven distinct aggregate commitments, one more than
`HieroVerifier.MAX_CACHED_AGGREGATES`.

Writes:
  signer-sets/hintsVk.bin   the 6-node roster's hinTS verification key (1,096 B)
  signer-sets/sig-NN.bin    hintsSig (1,248 B) by the NN-th signer set of SIGNER_SETS

Usage: python3 generate_signer_sets.py <tss launcher, e.g. tss-hints/bin/tss>   (needs JDK 25)
"""

import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile

from generate import HINTS_VK_LEN

SIGNER_SETS = [
    "0,1,2,3,4,5",
    "0,1,2,3,4", "0,1,2,3,5", "0,1,2,4,5", "0,1,3,4,5", "0,2,3,4,5", "1,2,3,4,5",
    "0,1,2,3", "0,1,2,4", "0,1,2,5", "0,1,3,4",
]


def sha256(*parts):
    return hashlib.sha256(b"".join(parts)).digest()


def first_path_root(state_proof_json):
    """Folds the first path of `stateProof.json` as `ClprHieroProofIndex.fold` does."""
    path = state_proof_json["paths"][0]
    acc = sha256(b"\x00", base64.b64decode(path["stateItemLeaf"]))
    for sibling in path["siblings"]:
        node = base64.b64decode(sibling.get("hash", ""))
        if not node:
            acc = sha256(b"\x01", acc)
        elif sibling.get("isLeft"):
            acc = sha256(b"\x02", node, acc)
        else:
            acc = sha256(b"\x02", acc, node)
    return acc


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    tss = sys.argv[1]
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "signer-sets")
    os.makedirs(out_dir, exist_ok=True)
    root = first_path_root(json.load(open(os.path.join(here, "stateProof.json"))))

    with tempfile.TemporaryDirectory() as tmp:
        roster = os.path.join(tmp, "roster")
        subprocess.run([tss, "init", "--nodes", "6", "--out", roster], check=True, capture_output=True)
        key = None
        commitments = set()
        for n, signers in enumerate(SIGNER_SETS):
            out = os.path.join(tmp, f"sig-{n:02d}.json")
            cmd = [tss, "sign", "--roster", roster, "--message", root.hex(), "--signers", signers, "--out", out]
            subprocess.run(cmd, check=True, capture_output=True)
            sig = json.load(open(out))
            if not sig["verified"]:
                sys.exit(f"signer set {signers} did not verify")
            signature = bytes.fromhex(sig["signature"])
            key = key or signature[:HINTS_VK_LEN]
            if signature[:HINTS_VK_LEN] != key:
                sys.exit("signer sets signed under different keys")
            hints_sig = signature[HINTS_VK_LEN:]
            commitments.add(hints_sig[:128])
            open(os.path.join(out_dir, f"sig-{n:02d}.bin"), "wb").write(hints_sig)
        if len(commitments) != len(SIGNER_SETS):
            sys.exit("signer sets produced repeated aggregates")
        open(os.path.join(out_dir, "hintsVk.bin"), "wb").write(key)
    print(f"wrote {len(SIGNER_SETS)} signatures over block root {root.hex()} to {out_dir}")


if __name__ == "__main__":
    main()
