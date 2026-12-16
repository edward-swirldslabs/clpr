import { describe, expect, it } from "vitest";

import {
  formatAccountId,
  HIERO_EVM_NATIVE_DECIMALS,
  longZeroAddress,
  longZeroContractId,
  parseAccountId,
  parseHapiEndpoint,
  qualifyAccountId,
  TINYBAR_PER_HBAR,
  WEIBAR_PER_TINYBAR,
} from "./hiero.js";

describe("Hiero units", () => {
  it("puts one HBAR at 18 decimals over JSON-RPC and 8 inside the EVM", () => {
    expect(TINYBAR_PER_HBAR).toBe(10n ** BigInt(HIERO_EVM_NATIVE_DECIMALS));
    expect(TINYBAR_PER_HBAR * WEIBAR_PER_TINYBAR).toBe(10n ** 18n);
  });
});

describe("qualifyAccountId", () => {
  const net = { shard: 11n, realm: 12n };

  it("puts a bare account number on the network's shard and realm", () => {
    expect(formatAccountId(qualifyAccountId("1002", net))).toBe("11.12.1002");
    expect(formatAccountId(qualifyAccountId("1002", { shard: 0n, realm: 0n }))).toBe("0.0.1002");
  });

  it("keeps a qualified id on the network, and refuses one from another shard or realm", () => {
    expect(formatAccountId(qualifyAccountId("11.12.3", net))).toBe("11.12.3");
    expect(() => qualifyAccountId("0.0.3", net)).toThrow(/not on shard 11, realm 12/);
  });

  it("refuses what is not an account id", () => {
    expect(() => qualifyAccountId("0x1234", net)).toThrow(/not an account id/);
    expect(() => qualifyAccountId("1.2", net)).toThrow(/not an account id/);
  });
});

describe("parseAccountId", () => {
  it("reads a shard.realm.num id and refuses a bare number", () => {
    expect(parseAccountId("11.12.3")).toEqual({ shard: 11n, realm: 12n, num: 3n });
    expect(() => parseAccountId("3")).toThrow(/shard\.realm\.num/);
  });
});

describe("longZeroAddress", () => {
  it("packs shard, realm and num into 20 bytes", () => {
    expect(longZeroAddress("0.0.366")).toBe("0x000000000000000000000000000000000000016e");
    expect(longZeroAddress("0.0.367")).toBe("0x000000000000000000000000000000000000016f");
    expect(longZeroAddress("1.2.3")).toBe("0x0000000100000000000000020000000000000003");
  });
});

describe("longZeroContractId", () => {
  it("reads the entity number of a long-zero address on shard 0, realm 0", () => {
    expect(longZeroContractId("0x00000000000000000000000000000000000004d2")).toBe("0.0.1234");
    expect(longZeroContractId("0x0000000000000000000000000000000000ABCDEF")).toBe("0.0.11259375");
  });

  it("leaves an EVM-create address, the zero address and a malformed one to the Mirror Node", () => {
    expect(longZeroContractId("0xf8068B2F09d01491a8Aaa2e719c98db0c7fEd498")).toBeUndefined();
    expect(longZeroContractId("0x0000000000000000000000000000000000000000")).toBeUndefined();
    expect(longZeroContractId("0x04d2")).toBeUndefined();
  });
});

describe("parseHapiEndpoint", () => {
  it("falls back when the env value is unset", () => {
    expect(parseHapiEndpoint(undefined, "127.0.0.1:50211")).toBe("127.0.0.1:50211");
    expect(parseHapiEndpoint(" ", "127.0.0.1:50211")).toBe("127.0.0.1:50211");
  });

  it("reads a bare port as one on 127.0.0.1, and keeps a host:port", () => {
    expect(parseHapiEndpoint("50212", "x:1")).toBe("127.0.0.1:50212");
    expect(parseHapiEndpoint("localhost:50411", "x:1")).toBe("localhost:50411");
  });

  it("refuses a URL", () => {
    expect(() => parseHapiEndpoint("http://localhost:50411", "x:1")).toThrow(/host:port/);
  });
});
