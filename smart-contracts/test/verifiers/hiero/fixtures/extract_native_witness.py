"""Extracts `witness/native/` from hiero-consensus-node's `provenance-witnesses/native-v1.json` (PR #28085).

The JSON's generations are named by construction id: g1 is the initial key, g1 -> g2 -> g3 -> g4 are adopted, and g5
is a candidate g1 certified that never signed a block. Only SHA-256 witnesses are extracted as accepted vectors;
the SHA-384 witness is kept to check it is rejected. Native protobuf fields are flattened to raw bytes: the
construction id and hash algorithm are dropped, because the CLPR envelope carries neither.

Writes:
  g1.bin g2.bin g3.bin g4.bin g5.bin       1,096-byte hinTS verification keys
  cert12.bin cert23.bin cert34.bin cert15.bin   predecessor aggregates over the successor key
  w2-*                                     the SHA-256 witness signed by g2
  w4sha384-*                               the SHA-384 witness signed by g4 (48-byte sibling)
    each witness as -timestamp.bin, -sibling.bin and -signature.bin
  r-<name>-<part>.bin                      rejected vectors: w2 with only <part> replaced, checked under g2
                                           ("r-otherkey" is w2 unchanged, checked under g5, so it has no file)

Usage: python3 extract_native_witness.py <path to native-v1.json>
"""

import json
import os
import sys

# rejectedWitnesses index -> (fixture name, the one witness part it changes, the key it is checked under).
# Only the SHA-256 vectors whose mutation survives flattening.
REJECTED = {
    0: ("otherkey", None, "g5"),
    1: ("timestamp", "timestamp", "g2"),
    2: ("sibling", "sibling", "g2"),
    3: ("signature", "signature", "g2"),
    5: ("onethird", "signature", "g2"),
    6: ("swapped", "signature", "g2"),
}
PARTS = {"timestamp": 2, "sibling": 3, "signature": 4}


def varint(b, i):
    value, shift = 0, 0
    while True:
        byte = b[i]
        i += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return value, i


def fields(hex_wire):
    """Top-level protobuf fields of a HintsKeyWitness: {1: id, 2: timestamp, 3: sibling, 4: signature, 5: alg}."""
    b, i, out = bytes.fromhex(hex_wire), 0, {}
    while i < len(b):
        key, i = varint(b, i)
        if key & 7 == 0:
            out[key >> 3], i = varint(b, i)
        else:
            length, i = varint(b, i)
            out[key >> 3], i = b[i:i + length], i + length
    return out


def main():
    data = json.load(open(sys.argv[1]))
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "witness", "native")
    os.makedirs(out_dir, exist_ok=True)
    out = {}

    keys = {g["verificationKeyHex"]: f"g{g['constructionId']}" for g in data["generations"]}
    for hex_key, name in keys.items():
        out[name] = bytes.fromhex(hex_key)
    if keys[data["initialVerificationKeyHex"]] != "g1":
        sys.exit("initial key is not generation 1")

    for cert in data["certificates"] + [data["abandonedCandidateCertificate"]]:
        name = "cert" + keys[cert["sourceVerificationKeyHex"]][1:] + keys[cert["targetVerificationKeyHex"]][1:]
        out[name] = bytes.fromhex(cert["signatureHex"])

    def witness(prefix, w):
        if w.get(5, 0) not in (0, 1):
            sys.exit(f"{prefix}: unknown hash algorithm")
        out[f"{prefix}-timestamp"] = w[2]
        out[f"{prefix}-sibling"] = w[3]
        out[f"{prefix}-signature"] = w[4]

    base = None
    for w in data["witnesses"]:
        f = fields(w["protobufHex"])
        name = "w" + str(w["targetConstructionId"]) + ("" if w["hashAlgorithm"] == "SHA2_256" else "sha384")
        witness(name, f)
        if name == "w2":
            base = f

    for index, (name, part, key) in REJECTED.items():
        rejected = data["rejectedWitnesses"][index]
        f = fields(rejected["witnessProtobufHex"])
        if f.get(5, 0) != 0:
            sys.exit(f"rejected witness {index} is not SHA-256")
        if keys[rejected["expectedVerificationKeyHex"]] != key:
            sys.exit(f"rejected witness {index} is not checked under {key}")
        for other, field in PARTS.items():
            if other != part and f[field] != base[field]:
                sys.exit(f"rejected witness {index} changes {other} as well as {part}")
        if part is not None:
            if f[PARTS[part]] == base[PARTS[part]]:
                sys.exit(f"rejected witness {index} does not change {part}")
            out[f"r-{name}-{part}"] = f[PARTS[part]]

    for name, value in out.items():
        open(os.path.join(out_dir, f"{name}.bin"), "wb").write(value)
    print(f"wrote {len(out)} fixtures to {out_dir}")


if __name__ == "__main__":
    main()
