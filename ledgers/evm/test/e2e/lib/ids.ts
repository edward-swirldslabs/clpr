/// TypeScript port of the CLPR identifier derivations.
/// These MUST byte-for-byte match the Solidity originals:
///   - ChannelLogic._deriveChannelId               (service/logic/ChannelLogic.sol)
///   - ConnectorLib.deriveConnectorId              (service/libraries/service/ConnectorLib.sol)
///   - ConnectorLib.registrationDigest             (service/libraries/service/ConnectorLib.sol)
/// If you change anything here, update those source files in lockstep.

import {keccak256, toBytes, toHex, concat, encodePacked, type Hex} from "viem";

/// One end of a channel: its chain, its CLPR Service, and the verifier that service uses for the
/// other end. EVM addresses are the raw 20 bytes.
export interface ChannelSide {
    chainId: string;
    serviceAddress: Hex;
    verifier: Hex;
}

/// keccak256(A.chainId || A.serviceAddress || A.verifier || B.chainId || B.serviceAddress || B.verifier || salt),
/// every field replaced by its keccak256, A being the side whose hashed triple is lower (compared
/// field by field as uint256). Symmetric: either side may be passed as `a`.
/// Matches Solidity's `_deriveChannelId` in ChannelLogic.sol.
export function deriveChannelId(args: {a: ChannelSide; b: ChannelSide; salt: Hex}): Hex {
    const a = hashedSide(args.a);
    const b = hashedSide(args.b);
    const [lo, hi] = precedes(b, a) ? [b, a] : [a, b];
    return keccak256(concat([...lo, ...hi, args.salt]));
}

function hashedSide(side: ChannelSide): Hex[] {
    return [keccak256(toBytes(side.chainId)), keccak256(side.serviceAddress), keccak256(side.verifier)];
}

function precedes(x: Hex[], y: Hex[]): boolean {
    for (let i = 0; i < x.length; i++) {
        const xi = BigInt(x[i]);
        const yi = BigInt(y[i]);
        if (xi !== yi) return xi < yi;
    }
    return false;
}

/// keccak256(pubKey || salt), the same id on every channel and ledger.
/// Matches `ConnectorLib.deriveConnectorId`.
export function deriveConnectorId(args: {
    pubKey: Hex;                 // 64 bytes, X || Y
    salt: Hex;                   // bytes32
}): Hex {
    return keccak256(concat([toBytes(args.pubKey), toBytes(args.salt)]));
}

/// What the connector key signs for `createConnector`, before the Ethereum prefix:
///   keccak256(chainId || service || channelId || connectorId || connectorContract || admin || stake)
/// Pass it to viem's `signMessage` as `message: { raw: <digest> }`, which prepends the prefix and re-hashes.
/// `stake` is the call's `msg.value` in native mode and `minLockedStake` in token mode.
/// Matches `ConnectorLib.registrationDigest`.
export function connectorRegistrationDigest(args: {
    chainId: bigint;
    service: Hex;
    channelId: Hex;
    connectorId: Hex;
    connectorContract: Hex;
    admin: Hex;
    stake: bigint;
}): Hex {
    return keccak256(
        encodePacked(
            ["uint256", "address", "bytes32", "bytes32", "address", "address", "uint256"],
            [args.chainId, args.service, args.channelId, args.connectorId, args.connectorContract, args.admin, args.stake]
        )
    );
}

/// Convenience: a deterministic 64-byte uncompressed secp256k1 pubkey from
/// a viem-style Account. Drops the 0x04 prefix that secp256k1 libraries add.
/// `account.publicKey` is the 65-byte uncompressed (0x04 + X + Y).
export function uncompressedPubKey64(publicKey: Hex): Hex {
    const bytes = toBytes(publicKey);
    if (bytes.length === 65 && bytes[0] === 0x04) {
        return toHex(bytes.slice(1)) as Hex;
    }
    if (bytes.length === 64) return publicKey;
    throw new Error(`expected 64- or 65-byte pubkey, got ${bytes.length} bytes`);
}
