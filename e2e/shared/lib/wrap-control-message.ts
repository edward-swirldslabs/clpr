/**
 * wrap-control-message.ts
 *
 * Wrap a serialized `ClprLedgerConfiguration` (the protobuf blob emitted by
 * hiero-consensus-node's `build-besu-qbft-trust-anchor.py`) in the three additional
 * length-delimited protobuf envelopes that `ClprProtobuf.decodeControlMessage`
 * expects:
 *
 *   ClprMessagePayload field 3 (control)        — tag 0x1a
 *     └─ ClprControlMessage field 1 (config_update oneof)  — tag 0x0a
 *          └─ ClprConfigUpdate field 1 (configuration)     — tag 0x0a
 *               └─ LedgerConfiguration                     — already encoded
 *
 * Used to build the `configProof` argument for Besu's `completeConnection`
 * so that `HieroVerifier.verifyConfig` returns a populated `seedEndpoints`
 * array (instead of the empty short-circuit triggered by `bytes.length == 0`),
 * which in turn populates the connection's per-connection peer endpoint roster
 * read by clpr-relay-app's `RelayInstance` at startup.
 */

function encodeVarint(n: number): Uint8Array {
  if (n < 0) throw new Error(`varint cannot encode negative value: ${n}`);
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v & 0x7f);
  return Uint8Array.from(out);
}

function pbWrap(tag: number, inner: Uint8Array): Uint8Array {
  const lenBytes = encodeVarint(inner.length);
  const out = new Uint8Array(1 + lenBytes.length + inner.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(inner, 1 + lenBytes.length);
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0) throw new Error(`odd-length hex string: ${hex}`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Wrap a `ClprLedgerConfiguration`-hex blob in the three outer envelopes
 * required by `HieroVerifier.verifyConfig`'s non-empty-proof path.
 */
export function wrapLedgerConfigAsControlMessage(ledgerConfigHex: string): string {
  const inner = hexToBytes(ledgerConfigHex);
  const layer3 = pbWrap(0x0a, inner);   // ClprConfigUpdate field 1 = configuration
  const layer2 = pbWrap(0x0a, layer3);  // ClprControlMessage field 1 = config_update oneof
  const layer1 = pbWrap(0x1a, layer2);  // ClprMessagePayload field 3 = control
  return bytesToHex(layer1);
}
