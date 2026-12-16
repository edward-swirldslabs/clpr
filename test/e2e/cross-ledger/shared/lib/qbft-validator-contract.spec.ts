import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import { ADMIN_SLOT, VALIDATORS_SLOT, validatorContractStorage } from "./qbft-validator-contract.js";

const V = ["0x627306090abaB3A6e1400e9345bC60c78a8BEf57", "0xf17f52151EbEF6C7334FAD080c5704D77216b732"];
const ADMIN = "0xFE3B557E8Fb62b89F4916B721be55cEb828dBd73";
const word = (v: bigint) => ethers.toBeHex(v, 32).slice(2);

describe("validatorContractStorage", () => {
  it("lays out address[] validators at slot 0 and the admin at slot 1, as QbftValidatorSet.sol declares them", () => {
    const base = BigInt(ethers.keccak256(ethers.toBeHex(0n, 32)));
    expect(validatorContractStorage(V, ADMIN)).toEqual({
      [word(VALIDATORS_SLOT)]: word(2n),
      [word(ADMIN_SLOT)]: word(BigInt(ADMIN)),
      [word(base)]: word(BigInt(V[0])),
      [word(base + 1n)]: word(BigInt(V[1])),
    });
  });

  it("writes 32-byte keys and values without 0x, the form Besu's genesis alloc takes", () => {
    for (const [k, v] of Object.entries(validatorContractStorage(V, ADMIN))) {
      expect(k).toMatch(/^[0-9a-f]{64}$/);
      expect(v).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
