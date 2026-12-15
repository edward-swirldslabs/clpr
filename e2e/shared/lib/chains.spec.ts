import { afterEach, describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { clientCallRecord, createJsonRpcProvider, getEvmSpokeSigner, networkForUrl } from "./chains.js";
import { RPC_POLLING_INTERVAL_MS } from "./timeouts.js";

describe("getEvmSpokeSigner", () => {
  const envKeys = [
    "BESU_RPC_URL",
    "DEPLOYER_PRIVATE_KEY",
  ] as const;
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("resolves the RPC URL and primary signer key from the network catalog", () => {
    const key = `0x${"11".repeat(32)}`;
    process.env.BESU_RPC_URL = "http://127.0.0.1:18545";
    process.env.DEPLOYER_PRIVATE_KEY = key;

    const signer = getEvmSpokeSigner("besu1");

    expect(signer.privateKey).toBe(key);
    expect((signer.provider as ethers.JsonRpcProvider)._getConnection().url).toBe(
      "http://127.0.0.1:18545",
    );
  });
});

describe("createJsonRpcProvider", () => {
  it("polls at the harness interval instead of the 4s ethers default", () => {
    const provider = createJsonRpcProvider("http://127.0.0.1:18545");

    expect(provider.pollingInterval).toBe(RPC_POLLING_INTERVAL_MS);
    expect(provider._getConnection().url).toBe("http://127.0.0.1:18545");
  });
});

describe("clientCallRecord (coverage bookkeeping)", () => {
  const call = (method: string, data?: string) => ({
    jsonrpc: "2.0" as const,
    id: 1,
    method,
    params: [{ to: "0xABCDEF0000000000000000000000000000000001", data }, "latest"],
  });

  it("records a successful eth_call by selector", () => {
    expect(clientCallRecord("besu1", call("eth_call", "0x12345678aa"), { id: 1, result: "0x" }, 5)).toEqual({
      network: "besu1",
      method: "eth_call",
      to: "0xabcdef0000000000000000000000000000000001",
      selector: "0x12345678",
      ok: true,
      ms: 5,
    });
  });

  it("records a revert with its data", () => {
    const rec = clientCallRecord(
      "hiero1",
      call("eth_estimateGas", "0x12345678"),
      { id: 1, error: { code: 3, message: "execution reverted", data: "0xdeadbeef" } },
      5,
    );
    expect(rec).toMatchObject({ ok: false, revert: "0xdeadbeef", method: "eth_estimateGas" });
  });

  it("ignores other methods and errors that are not reverts", () => {
    expect(clientCallRecord("besu1", call("eth_getLogs"), { id: 1, result: [] }, 5)).toBeUndefined();
    expect(
      clientCallRecord("besu1", call("eth_call", "0x12345678"), { id: 1, error: { code: -32603, message: "timeout" } }, 5),
    ).toBeUndefined();
  });
});

describe("networkForUrl", () => {
  it("names the catalog network whose JSON-RPC URL it is, and skips a network that has none", () => {
    expect(networkForUrl("http://localhost:8545")).toBe("besu1");
    expect(networkForUrl("http://localhost:7575")).toBe("http://localhost:7575");
  });
});
