import { describe, expect, it } from "vitest";
import { FIXTURE_ENVIRONMENTS } from "./catalog/environments.fixture.js";
import { describeRpcFailure, eip155ChainId, hostOf, preflight, preflightNetworks, requiredVariables, type RpcCall } from "./env-preflight.js";

const staging = FIXTURE_ENVIRONMENTS.staging!;

/** Every variable a CLPR run against staging needs, set to a plausible value. */
function clprVars(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const vars: Record<string, string | undefined> = {};
  for (const name of requiredVariables(staging, "clpr")) vars[name] = "x";
  return {
    ...vars,
    BESU_RPC_URL: "http://besu",
    HIERO_RPC_URL: "http://hiero",
    BESU_CAIP_CHAIN_ID: "eip155:1001",
    HIERO_CAIP_CHAIN_ID: "eip155:1002",
    CLPR_SERVICE_ADDRESS: "0xservice",
    ...overrides,
  };
}

/** A fake JSON-RPC: chain ids by URL, and the addresses with no code. */
function fakeRpc(chains: Record<string, number>, noCode: string[] = [], down: string[] = []): RpcCall {
  return async (url, method, params) => {
    if (down.includes(url)) throw new Error("connect ECONNREFUSED");
    if (method === "eth_chainId") return `0x${chains[url]!.toString(16)}`;
    if (method === "eth_getCode") return noCode.includes(params[0] as string) ? "0x" : "0x6080";
    throw new Error(`unexpected ${method}`);
  };
}

const chains = { "http://besu": 1001, "http://hiero": 1002 };

describe("preflightNetworks", () => {
  it("takes the networks the product binds and the test code can reach", () => {
    expect(preflightNetworks(staging, "clpr")).toEqual(["besu1", "hiero1"]);
  });
});

describe("requiredVariables", () => {
  it("asks a CLPR run for its own keys, and none of a network no test code addresses", () => {
    const names = requiredVariables(staging, "clpr");
    expect(names).toEqual(expect.arrayContaining(["DEPLOYER_PRIVATE_KEY", "BESU_RPC_URL", "HIERO_RPC_URL", "CLPR_SERVICE_ADDRESS", "CONNECTION_ID", "CONNECTOR_ID"]));
    expect(names.filter((n) => n.startsWith("HIERO3_"))).toEqual([]);
  });

  it("asks for no HAPI endpoint, which no environment declares yet", () => {
    for (const product of ["clpr"] as const) {
      expect(requiredVariables(staging, product).filter((n) => /HAPI|GRPC|DEPLOYER_ACCOUNT_ID/.test(n))).toEqual([]);
    }
  });
});

describe("preflight", () => {
  it("passes when every variable is set, every endpoint answers on its chain, and every address has code", async () => {
    expect(await preflight(staging, "clpr", clprVars(), fakeRpc(chains))).toEqual([]);
  });

  it("names each missing variable by its prefixed name", async () => {
    const problems = await preflight(staging, "clpr", clprVars({ CONNECTION_ID: undefined, DEPLOYER_PRIVATE_KEY: "" }), fakeRpc(chains));
    expect(problems.filter((p) => p.check === "variable").map((p) => p.message).sort()).toEqual([
      "STAGING_CONNECTION_ID is not set",
      "STAGING_DEPLOYER_PRIVATE_KEY is not set",
    ]);
  });

  it("requires the CAIP-2 id of each JSON-RPC, so the chain-id check never skips without a word", async () => {
    const problems = await preflight(staging, "clpr", clprVars({ BESU_CAIP_CHAIN_ID: undefined }), fakeRpc(chains));
    expect(problems).toEqual([{ check: "variable", message: "STAGING_BESU_CAIP_CHAIN_ID is not set" }]);
  });

  it("names an endpoint that doesn't answer, and skips its other checks", async () => {
    const problems = await preflight(staging, "clpr", clprVars(), fakeRpc(chains, ["0xservice"], ["http://besu"]));
    expect(problems).toEqual([{ check: "endpoint", message: "besu1: STAGING_BESU_RPC_URL (besu) doesn't answer: connect ECONNREFUSED" }]);
  });

  it("names an endpoint by its variable and host, never its whole URL, which may hold an API key", async () => {
    const url = "https://rpc.example:8545/v1/SECRETKEY?apikey=SECRET2";
    const rpc: RpcCall = async () => { throw new Error("connect ECONNREFUSED"); };
    const problems = await preflight(staging, "clpr", clprVars({ BESU_RPC_URL: url }), rpc);
    const message = problems.find((p) => p.check === "endpoint")!.message;
    expect(message).toContain("(rpc.example:8545)");
    expect(message).not.toMatch(/SECRET/);
  });

  it("names a chain id the endpoint doesn't serve", async () => {
    const problems = await preflight(staging, "clpr", { ...clprVars(), BESU_CAIP_CHAIN_ID: "eip155:1009" }, fakeRpc(chains));
    expect(problems.filter((p) => p.check === "chain-id").map((p) => p.message)).toEqual([
      "besu1: STAGING_BESU_CAIP_CHAIN_ID says chain 1009, but STAGING_BESU_RPC_URL serves chain 1001",
    ]);
  });

  it("names an address with no code", async () => {
    const problems = await preflight(staging, "clpr", clprVars(), fakeRpc(chains, ["0xservice"]));
    expect(problems).toEqual([{ check: "code", message: "besu1: STAGING_CLPR_SERVICE_ADDRESS (0xservice) has no code" }]);
  });
});

describe("helpers", () => {
  it("keeps only the host of a URL", () => {
    expect(hostOf("https://a.example/path?key=x")).toBe("a.example");
    expect(hostOf("not a url")).toBe("an invalid URL");
  });

  it("reads the chain id of an eip155 CAIP-2 id only", () => {
    expect(eip155ChainId("eip155:1001")).toBe(1001n);
    expect(eip155ChainId("hiero:localnet")).toBeUndefined();
  });

  it("tells what to do about a TLS-intercepting proxy", () => {
    const e = Object.assign(new Error("fetch failed"), { cause: { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", message: "unable to get local issuer certificate" } });
    expect(describeRpcFailure(e)).toMatch(/NODE_EXTRA_CA_CERTS/);
  });
});
