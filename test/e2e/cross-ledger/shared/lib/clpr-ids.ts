/**
 * CLPR identifier derivations — ethers port of clpr-smart-contracts/test/e2e/lib/ids.ts.
 *
 * Must match Solidity byte-for-byte:
 *   - ChannelLogic._deriveChannelId                          (src/logic/ChannelLogic.sol)
 *   - ConnectorLib.deriveConnectorId / registrationDigest     (src/libraries/service/ConnectorLib.sol)
 *
 * If you change anything here, update those source files in lockstep.
 */

import { ethers } from "ethers";

/**
 * One end of a channel: its chain id, its CLPR service, and the verifier that service checks the
 * other end with. Addresses are 0x-hex bytes in the end's own encoding: 20 bytes on an EVM ledger,
 * and a Hiero entity's long-zero address on Hiero.
 */
export interface ChannelSide {
  chainId: string;
  serviceAddress: string;
  verifier: string;
}

/**
 * channelId = keccak256(A.chainId || A.serviceAddress || A.verifier || B.chainId || B.serviceAddress || B.verifier || salt),
 * every field replaced by its keccak256, A being the side whose hashed triple is lower (compared
 * field by field as uint256). Symmetric: either side may be passed as `a`.
 * Matches ChannelLogic._deriveChannelId.
 */
export function deriveChannelId(args: { a: ChannelSide; b: ChannelSide; salt: string }): string {
  const a = hashedSide(args.a);
  const b = hashedSide(args.b);
  const [lo, hi] = precedes(b, a) ? [b, a] : [a, b];
  return ethers.keccak256(ethers.concat([...lo, ...hi, ethers.getBytes(args.salt)]));
}

function hashedSide(side: ChannelSide): string[] {
  return [
    ethers.keccak256(ethers.toUtf8Bytes(side.chainId)),
    ethers.keccak256(ethers.getBytes(side.serviceAddress)),
    ethers.keccak256(ethers.getBytes(side.verifier)),
  ];
}

function precedes(x: string[], y: string[]): boolean {
  for (let i = 0; i < x.length; i++) {
    const [xi, yi] = [BigInt(x[i]), BigInt(y[i])];
    if (xi !== yi) return xi < yi;
  }
  return false;
}

/**
 * connectorId = keccak256(pubKey64 || salt). It names no channel, so one key and salt give the same
 * connector id on every channel and ledger. Matches ConnectorLib.deriveConnectorId and
 * hiero-consensus-node's ClprCreateConnectorHandler.
 */
export function deriveConnectorId(args: { pubKey64: string; salt: string }): string {
  return ethers.keccak256(ethers.concat([ethers.getBytes(args.pubKey64), ethers.getBytes(args.salt)]));
}

/**
 * What a connector key signs for a Solidity ClprService's createConnector, before the Ethereum
 * prefix: keccak256(block.chainid || service || channelId || connectorId || connectorContract || admin ||
 * stake), every field packed at its full width. Matches ConnectorLib.registrationDigest; sign it with
 * `wallet.signMessage(ethers.getBytes(digest))`.
 */
export function connectorRegistrationDigest(args: {
  chainId: bigint;
  service: string;
  channelId: string;
  connectorId: string;
  connectorContract: string;
  admin: string;
  stake: bigint;
}): string {
  return ethers.keccak256(
    ethers.solidityPacked(
      ["uint256", "address", "bytes32", "bytes32", "address", "address", "uint256"],
      [args.chainId, args.service, args.channelId, args.connectorId, args.connectorContract, args.admin, args.stake],
    ),
  );
}

/**
 * Compute the 64-byte uncompressed secp256k1 public key (X || Y, no 0x04 prefix) for
 * a given private key. This is the form ConnectorLib._ecrecoverCheck expects:
 *   address(uint160(uint256(keccak256(pubKey64))))  ==  wallet.address
 */
export function uncompressedPubKey64(privateKey: string): string {
  const sk = new ethers.SigningKey(privateKey);
  const uncompressed = sk.publicKey; // "0x04" || X || Y, 65 bytes
  const bytes = ethers.getBytes(uncompressed);
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error(`unexpected pubkey shape: ${bytes.length} bytes, prefix 0x${bytes[0]?.toString(16)}`);
  }
  return ethers.hexlify(bytes.slice(1));
}

