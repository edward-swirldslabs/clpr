"""Minimal protobuf codec for com.hedera.hapi.block.stream.StateProof (the fields ClprHieroStateProof reads)."""


def _varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _ld(field, data):
    return _varint(field << 3 | 2) + _varint(len(data)) + data


def _vi(field, v):
    return _varint(field << 3) + _varint(v)


def encode_state_proof(paths, signature):
    """paths: [{"siblings": [(is_left, hash)], "next": int, "state_item_leaf"/"hash"/"timestamp_leaf": bytes}]"""
    out = b""
    for p in paths:
        mp = b""
        for is_left, h in p["siblings"]:
            mp += _ld(1, (_vi(1, 1) if is_left else b"") + _ld(2, h))
        mp += _vi(2, p["next"])
        for field, key in ((3, "hash"), (4, "state_item_leaf"), (6, "timestamp_leaf")):
            if key in p:
                mp += _ld(field, p[key])
        out += _ld(1, mp)
    return out + _ld(2, _ld(1, signature))


def _read_varint(buf, i):
    v = shift = 0
    while True:
        b = buf[i]
        i += 1
        v |= (b & 0x7F) << shift
        shift += 7
        if not b & 0x80:
            return v, i


def fields(buf):
    i = 0
    while i < len(buf):
        key, i = _read_varint(buf, i)
        if key & 7 == 0:
            v, i = _read_varint(buf, i)
        else:
            n, i = _read_varint(buf, i)
            v, i = buf[i:i + n], i + n
        yield key >> 3, v


def decode_state_proof(buf):
    paths, sig = [], None
    for f, v in fields(buf):
        if f == 1:
            p = {"siblings": [], "next": None}
            for pf, pv in fields(v):
                if pf == 1:
                    sib = dict(fields(pv))
                    p["siblings"].append((bool(sib.get(1, 0)), sib.get(2, b"")))
                elif pf == 2:
                    p["next"] = pv
                else:
                    p[{3: "hash", 4: "state_item_leaf", 5: "block_item_leaf", 6: "timestamp_leaf"}[pf]] = pv
            paths.append(p)
        elif f == 2:
            sig = dict(fields(v))[1]
    return paths, sig
