import { afterEach, describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { deriveTxSenderKey, resolveTxSenderKey, TX_SENDER_ID_ENV } from "./tx-sender.js";

const BASE_KEY = `0x${"11".repeat(32)}`;

describe("deriveTxSenderKey", () => {
  it("is deterministic per sender id and distinct across ids", () => {
    const trackA = deriveTxSenderKey(BASE_KEY, "track-a");

    expect(deriveTxSenderKey(BASE_KEY, "track-a")).toBe(trackA);
    expect(deriveTxSenderKey(BASE_KEY, "track-b")).not.toBe(trackA);
    expect(trackA).not.toBe(BASE_KEY);
  });

  it("accepts a base key without the 0x prefix", () => {
    expect(deriveTxSenderKey("11".repeat(32), "track-a")).toBe(deriveTxSenderKey(BASE_KEY, "track-a"));
  });

  it("yields a usable secp256k1 key", () => {
    expect(new ethers.Wallet(deriveTxSenderKey(BASE_KEY, "track-a")).address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("rejects an empty sender id", () => {
    expect(() => deriveTxSenderKey(BASE_KEY, "")).toThrow(/non-empty/);
  });
});

describe("resolveTxSenderKey", () => {
  const saved = process.env[TX_SENDER_ID_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[TX_SENDER_ID_ENV];
    else process.env[TX_SENDER_ID_ENV] = saved;
  });

  it("returns the base key when no sender id is set", () => {
    delete process.env[TX_SENDER_ID_ENV];

    expect(resolveTxSenderKey(BASE_KEY)).toBe(BASE_KEY);
  });

  it("returns the derived key when a sender id is set", () => {
    process.env[TX_SENDER_ID_ENV] = "track-a";

    expect(resolveTxSenderKey(BASE_KEY)).toBe(deriveTxSenderKey(BASE_KEY, "track-a"));
  });
});
