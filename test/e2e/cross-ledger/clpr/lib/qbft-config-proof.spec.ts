import { ethers } from "ethers";
import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { storageValueToBytes32, validatorArraySlots, withContractModeValidatorSource } from "./qbft-config-proof.js";

describe("storageValueToBytes32", () => {
  it("pads a quantity whose top nibble is zero, which has an odd number of digits", () => {
    const odd = "0x75169ec836775ab56f7cf1321d12e32d329a54e5f8ab3c64e514eb1ebad55d2";
    expect(odd.length).toBe(65);
    expect(storageValueToBytes32(odd)).toBe("0x0" + odd.slice(2));
  });

  it("leaves a full-width value as it is", () => {
    const full = "0x" + "ab".repeat(32);
    expect(storageValueToBytes32(full)).toBe(full);
  });

  it("reads an empty slot as 32 zero bytes", () => {
    expect(storageValueToBytes32("0x0")).toBe("0x" + "00".repeat(32));
  });
});

// The messages of hiero-consensus-node's clpr_qbft_ledger_configuration_payload.proto that the Hiero
// QBFT verifiers parse strictly (field numbers and types as there; ledger_configuration left out).
const PAYLOAD_PROTO = protobuf.parse(`
  syntax = "proto3";
  message BlockHeader { bytes rlp = 1; }
  message StorageProofEntry { bytes key = 1; bytes value = 2; repeated bytes proof = 3; }
  message QbftContractModeValidatorSource {
    bytes validator_contract_address = 1;
    bytes array_slot = 2;
    repeated bytes validator_contract_account_proof = 3;
    repeated StorageProofEntry validator_contract_storage_proofs = 4;
  }
  message ClprQbftLedgerConfigurationPayload {
    BlockHeader current_block_header = 3;
    repeated bytes clpr_service_account_proof = 4;
    QbftContractModeValidatorSource contract_mode_validator_source = 6;
  }
`).root.lookupType("ClprQbftLedgerConfigurationPayload");

describe("withContractModeValidatorSource", () => {
  const array = { contract: "0x0000000000000000000000000000000000007777", slot: 0n };
  const accountProof = ["0xf851aa", "0xe2bb"];
  // eth_getProof answers keys as quantities, without leading zeros.
  const storageProof = [
    { key: "0x0", value: "0x2", proof: ["0xc1", "0xc2"] },
    { key: "0x290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563", value: "0xd4", proof: ["0xc3"] },
    { key: "0x290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e564", value: "0xa1", proof: ["0xc4"] },
  ];
  const calls: unknown[][] = [];
  const provider = {
    getStorage: async () => "0x" + "00".repeat(31) + "02",
    send: async (method: string, params: unknown[]) => {
      calls.push([method, ...params]);
      return { accountProof, storageProof };
    },
  } as unknown as ethers.JsonRpcProvider;
  // A payload as the Hiero repo's tool builds it, cut to its header and account proof (fields 3 and 4).
  const header = ethers.encodeRlp(["0x01", "0x02"]);
  const built = PAYLOAD_PROTO.encode({ currentBlockHeader: { rlp: ethers.getBytes(header) }, clprServiceAccountProof: [Uint8Array.of(0xaa)] }).finish();

  it("proves the array's length and every member at the payload's block, as field 6", async () => {
    const payload = await withContractModeValidatorSource(ethers.hexlify(built), provider, array, 0x1a2);
    expect(calls).toEqual([["eth_getProof", array.contract, validatorArraySlots(0n, 2), "0x1a2"]]);

    const decoded = PAYLOAD_PROTO.toObject(PAYLOAD_PROTO.decode(ethers.getBytes(payload)), { bytes: String }) as {
      currentBlockHeader: { rlp: string };
      contractModeValidatorSource: Record<string, unknown>;
    };
    const b64 = (hex: string) => Buffer.from(ethers.getBytes(hex)).toString("base64");
    expect(decoded.currentBlockHeader.rlp).toBe(b64(header));
    expect(decoded.contractModeValidatorSource).toEqual({
      validatorContractAddress: b64(array.contract),
      arraySlot: b64(ethers.toBeHex(0n, 32)),
      validatorContractAccountProof: accountProof.map(b64),
      // Keys as 32-byte words; no value, which the verifiers read from the proof's leaf.
      validatorContractStorageProofs: storageProof.map((p) => ({ key: b64(ethers.toBeHex(BigInt(p.key), 32)), proof: p.proof.map(b64) })),
    });
  });

  it("appends the field after the tool's, so the payload stays in field order", async () => {
    const payload = await withContractModeValidatorSource(ethers.hexlify(built), provider, array, 0x1a2);
    expect(payload.startsWith(ethers.hexlify(built))).toBe(true);
    expect(ethers.dataSlice(payload, built.length, built.length + 1)).toBe("0x32"); // field 6, length-delimited
  });
});
