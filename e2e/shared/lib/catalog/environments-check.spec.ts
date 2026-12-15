import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, environmentIds, environmentVariables, networkVariables, getEnvironment, type ExternalEnvironment } from "#catalog/environments.js";
import { envPrefix } from "../env-scope.js";
import { checkEnvironments } from "./environments-check.js";
import { FIXTURE_ENVIRONMENTS, useFixtureEnvironments } from "./environments.fixture.js";
import { externalNodeFacts, resolveCapability } from "./facts.js";

useFixtureEnvironments();
const staging = FIXTURE_ENVIRONMENTS.staging!;

/** The staging entry with `patch` applied, under another id so the registry stays untouched. */
function variant(patch: Partial<ExternalEnvironment>, id = "variant"): ExternalEnvironment {
  return { ...staging, id, ...patch };
}

describe("the environment registry", () => {
  it("passes its own checks", () => {
    expect(checkEnvironments()).toEqual([]);
  });

  it("looks an environment up, and names the known ones when asked for another", () => {
    expect(getEnvironment("staging").id).toBe("staging");
    expect(() => getEnvironment("nope")).toThrow(/known environments are staging, testnet/);
  });

  it("keys each environment by its own id", () => {
    for (const [key, env] of Object.entries(ENVIRONMENTS)) expect(env.id).toBe(key);
  });

  it("holds staging and the testnet, each with its own copy of the shared mesh", () => {
    expect(environmentIds()).toEqual(["staging", "testnet"]);
    expect(ENVIRONMENTS.testnet!.networks).toEqual(staging.networks);
    expect(ENVIRONMENTS.testnet!.networks).not.toBe(staging.networks);
    expect(ENVIRONMENTS.testnet!.networks.besu1).not.toBe(staging.networks.besu1);
  });

  it("gives each environment a prefix of its own", () => {
    expect(environmentIds().map(envPrefix)).toEqual(["STAGING_", "TESTNET_"]);
  });

  it("puts the testnet's networks under env:external/testnet", () => {
    const testnet = ENVIRONMENTS.testnet!;
    expect(externalNodeFacts(testnet, testnet.networks.hiero1!).env).toEqual(["external/testnet"]);
  });
});

describe("staging's facts", () => {
  const facts = (id: string) => externalNodeFacts(staging, staging.networks[id]!);

  it("belong to env:external/staging, and derive the interfaces from the type", () => {
    expect(facts("besu1").env).toEqual(["external/staging"]);
    expect(facts("besu1").interface).toEqual(["evm"]);
  });

  it("serve HAPI only where the entry says how to reach it, which no entry does yet", () => {
    expect(facts("hiero1").interface).toEqual(["evm"]);
    expect(facts("hiero3").interface).toEqual(["evm"]);
    const reachable = { ...staging.networks.hiero1!, hapi: { endpointEnv: "HIERO_HAPI_PORT" } };
    expect(externalNodeFacts(staging, reachable).interface).toEqual(["evm", "hapi"]);
  });

  it("resolve an undeclared axis to absent, so no probe runs there", () => {
    expect(resolveCapability(facts("hiero1"), "signers:rotatable")).toBe("absent");
    expect(resolveCapability(facts("hiero1"), "proof:hiero")).toBe("provided");
  });

  it("never provide env:local", () => {
    expect(resolveCapability(facts("besu1"), "env:local")).toBe("absent");
  });

  it("give a network no JSON-RPC where its entry names none", () => {
    expect(staging.networks.hiero3!.rpcUrlEnv).toBeUndefined();
  });
});

describe("networkVariables", () => {
  it("lists each variable with the networks that name it", () => {
    const named = networkVariables(staging);
    expect(named.get("BESU_RPC_URL")).toEqual(["besu1"]);
    expect(named.get("MIRROR_REST_URL")).toEqual(["hiero1"]);
    expect([...named.values()].every((networks) => networks.length === 1)).toBe(true);
  });
});

describe("environmentVariables", () => {
  const names = environmentVariables(staging);

  it("lists every variable once: endpoints, state keys, signer keys and connection keys", () => {
    expect(new Set(names).size).toBe(names.length);
    for (const key of ["BESU_RPC_URL", "MIRROR_REST_URL", "CLPR_SERVICE_ADDRESS", "DEPLOYER_PRIVATE_KEY", "CONNECTION_ID"]) {
      expect(names, key).toContain(key);
    }
  });

  it("names no variable that no code reads: node account ids, hiero3's", () => {
    expect(names.filter((n) => /NODE_ACCOUNT_ID$|^HIERO3_/.test(n))).toEqual([]);
  });

  it("gives the testnet the same variables as staging, since they share one mesh", () => {
    expect(environmentVariables(FIXTURE_ENVIRONMENTS.testnet!)).toEqual(names);
  });
});

describe("checkEnvironments", () => {
  const messages = (env: ExternalEnvironment | ExternalEnvironment[]) =>
    checkEnvironments(Array.isArray(env) ? env : [env]).map((f) => f.message);

  it("rejects an id that can't make a variable prefix", () => {
    expect(messages(variant({}, "Bad_Id"))[0]).toMatch(/invalid environment id/);
  });

  it("rejects prefixes that capture each other's variables", () => {
    const found = messages([variant({}, "testnet"), variant({}, "testnet-eu")]);
    expect(found.some((m) => /prefix TESTNET_EU_ and TESTNET_ overlap/.test(m))).toBe(true);
  });

  it("rejects two networks naming the same endpoint variable", () => {
    const networks = { ...staging.networks, hiero3: { ...staging.networks.hiero3!, rpcUrlEnv: "HIERO_RPC_URL" } };
    expect(messages(variant({ networks }))).toContain(
      'environment "variant": networks hiero1, hiero3 all name the variable HIERO_RPC_URL',
    );
  });

  it("rejects a fact the registry doesn't spell", () => {
    const networks = {
      ...staging.networks,
      besu1: { ...staging.networks.besu1!, facts: { ...staging.networks.besu1!.facts, proof: "qbtf" as never } },
    };
    expect(messages(variant({ networks })).some((m) => /unregistered capability proof:qbtf/.test(m))).toBe(true);
  });

  it.each(["besu-1", "1besu", "Besu1", "besu_1"])("rejects the network id %j, which a key builder can't make a valid variable name of", (id) => {
    const networks = { ...staging.networks, [id]: staging.networks.besu1! };
    expect(messages(variant({ networks })).some((m) => m.includes(`network "${id}": a network id is lowercase letters and digits`))).toBe(true);
  });

  it("rejects a network whose id the local catalog gives another type", () => {
    const networks = { ...staging.networks, besu1: { ...staging.networks.besu1!, type: "hiero" as const } };
    expect(messages(variant({ networks })).some((m) => /network besu1: it is hiero here but besu in catalog\/networks.ts/.test(m))).toBe(true);
  });

  it("rejects a connection that names a network outside the environment", () => {
    const connections = [...staging.connections, { name: "direct", endpoints: ["besu1", "besu9"] as [string, string], topology: "two-relays" as const }];
    expect(messages(variant({ connections }))).toContain(
      'environment "variant": connection direct names besu9, which is not one of its networks',
    );
  });
});
