import { describe, expect, it } from "vitest";

import { deriveChannelId, type ChannelSide } from "./clpr-ids.js";

// Expected ids from the viem port in clpr-smart-contracts (test/e2e/lib/ids.ts), which its Foundry
// e2e suite checks against ChannelLogic.deriveChannelId.
const SALT = `0x${"5a".repeat(32)}`;
const BESU: ChannelSide = {
  chainId: "eip155:31337",
  serviceAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  verifier: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
};
const BESU2: ChannelSide = {
  chainId: "eip155:31338",
  serviceAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  verifier: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
};
const HIERO: ChannelSide = {
  chainId: "hiero:localnet",
  serviceAddress: "0x000000000000000000000000000000000000016e",
  verifier: "0x000000000000000000000000000000000000016f",
};

describe("deriveChannelId", () => {
  it("matches the contracts' derivation", () => {
    expect(deriveChannelId({ a: BESU, b: HIERO, salt: SALT })).toBe("0x7c16c7c1f09b4352879cb57024f36745994a29a1177c683349c751125a38df8e");
    expect(deriveChannelId({ a: BESU, b: BESU2, salt: SALT })).toBe("0x082f0e6d1ec6b1838dbd8bdbe411d9bd1244745f5f41f6d17bf4503817e83a33");
  });

  it("is the same from either side", () => {
    expect(deriveChannelId({ a: HIERO, b: BESU, salt: SALT })).toBe(deriveChannelId({ a: BESU, b: HIERO, salt: SALT }));
    expect(deriveChannelId({ a: BESU2, b: BESU, salt: SALT })).toBe(deriveChannelId({ a: BESU, b: BESU2, salt: SALT }));
  });

  it("changes with the salt and with either verifier", () => {
    const id = deriveChannelId({ a: BESU, b: HIERO, salt: SALT });
    expect(deriveChannelId({ a: BESU, b: HIERO, salt: `0x${"5b".repeat(32)}` })).not.toBe(id);
    expect(deriveChannelId({ a: { ...BESU, verifier: BESU2.verifier }, b: HIERO, salt: SALT })).not.toBe(id);
    expect(deriveChannelId({ a: BESU, b: { ...HIERO, verifier: "0x0000000000000000000000000000000000000171" }, salt: SALT })).not.toBe(id);
  });
});
