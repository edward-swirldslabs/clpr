import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_SELECTOR, envPrefix, loadEnvFile, scopeVariables, selectedEnvironment } from "./env-scope.js";
import { PROJECT_DIR, resolveStateFile } from "./paths.js";

const tmp: string[] = [];
afterEach(() => {
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function envFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-scope-"));
  tmp.push(dir);
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, content);
  return file;
}

const DOTENV = `
DEPLOYER_PRIVATE_KEY=0xlocal
BESU_RPC_URL=http://localhost:8545
TESTNET_DEPLOYER_PRIVATE_KEY=0xtestnet
TESTNET_HIERO1_RPC_URL=https://testnet.example
STAGING_DEPLOYER_PRIVATE_KEY=0xstaging
STAGING_HIERO1_RPC_URL=https://staging.example
`;

describe("envPrefix", () => {
  it("upper-cases the id and turns dashes into underscores", () => {
    expect(envPrefix("staging")).toBe("STAGING_");
    expect(envPrefix("testnet-eu")).toBe("TESTNET_EU_");
  });

  it.each(["", "Staging", "1st", "a_b", "a b"])("rejects the id %j", (id) => {
    expect(() => envPrefix(id)).toThrow(/invalid environment id/);
  });
});

describe("selectedEnvironment", () => {
  it("reads E2E_ENV, and is undefined on a local run", () => {
    expect(ENV_SELECTOR).toBe("E2E_ENV");
    expect(selectedEnvironment({ E2E_ENV: "staging" })).toBe("staging");
    expect(selectedEnvironment({ E2E_ENV: "  " })).toBeUndefined();
    expect(selectedEnvironment({})).toBeUndefined();
  });

  it("rejects an id that can't make a prefix", () => {
    expect(() => selectedEnvironment({ E2E_ENV: "Staging" })).toThrow(/invalid environment id/);
  });
});

describe("scopeVariables", () => {
  const vars = {
    DEPLOYER_PRIVATE_KEY: "0xlocal",
    STAGING_DEPLOYER_PRIVATE_KEY: "0xstaging",
    TESTNET_DEPLOYER_PRIVATE_KEY: "0xtestnet",
    STAGING_: "bare prefix",
  };

  it("keeps only the environment's variables, prefix stripped", () => {
    expect(scopeVariables(vars, "staging")).toEqual({ DEPLOYER_PRIVATE_KEY: "0xstaging" });
  });

  it("drops the other environments' variables on a local run", () => {
    expect(scopeVariables(vars, undefined, ["staging", "testnet"])).toEqual({ DEPLOYER_PRIVATE_KEY: "0xlocal" });
  });

  it("keeps every variable on a local run that knows no environment", () => {
    expect(scopeVariables(vars, undefined)).toEqual(vars);
  });
});

describe("loadEnvFile", () => {
  it("loads only the selected environment's variables, and none of the unprefixed ones", () => {
    const env: Record<string, string | undefined> = { E2E_ENV: "staging" };
    loadEnvFile(envFile(DOTENV), env);
    expect(env).toEqual({
      E2E_ENV: "staging",
      DEPLOYER_PRIVATE_KEY: "0xstaging",
      HIERO1_RPC_URL: "https://staging.example",
    });
  });

  it("switches environment by changing the selector alone", () => {
    const file = envFile(DOTENV);
    const env: Record<string, string | undefined> = { E2E_ENV: "testnet" };
    loadEnvFile(file, env);
    expect(env.DEPLOYER_PRIVATE_KEY).toBe("0xtestnet");
    expect(env.HIERO1_RPC_URL).toBe("https://testnet.example");
  });

  it("lets a prefixed shell variable win over the file, and over an unprefixed shell variable", () => {
    const env: Record<string, string | undefined> = {
      E2E_ENV: "staging",
      DEPLOYER_PRIVATE_KEY: "0xshell",
      STAGING_HIERO1_RPC_URL: "https://override.example",
    };
    loadEnvFile(envFile(DOTENV), env);
    expect(env.DEPLOYER_PRIVATE_KEY).toBe("0xstaging");
    expect(env.HIERO1_RPC_URL).toBe("https://override.example");
  });

  it("loads the shell's prefixed variables on an environment run with no file", () => {
    const env: Record<string, string | undefined> = { E2E_ENV: "staging", STAGING_NAMESPACE: "ns" };
    loadEnvFile(path.join(os.tmpdir(), "env-scope-no-such-file"), env);
    expect(env.NAMESPACE).toBe("ns");
  });

  it("on a local run, loads the unprefixed variables and none of the listed environments'", () => {
    const env: Record<string, string | undefined> = {};
    loadEnvFile(envFile(DOTENV), env, ["staging", "testnet"]);
    expect(env).toEqual({ DEPLOYER_PRIVATE_KEY: "0xlocal", BESU_RPC_URL: "http://localhost:8545" });
  });

  it("never takes the environment selector from the file, so a .env can't switch a local run", () => {
    const env: Record<string, string | undefined> = {};
    loadEnvFile(envFile(`E2E_ENV=testnet\n${DOTENV}`), env, ["staging", "testnet"]);
    expect(env.E2E_ENV).toBeUndefined();
    expect(env.DEPLOYER_PRIVATE_KEY).toBe("0xlocal");
  });

  it("never takes it from a prefixed variable either, in the file or the shell", () => {
    const env: Record<string, string | undefined> = { E2E_ENV: "staging", STAGING_E2E_ENV: "testnet" };
    loadEnvFile(envFile(`STAGING_E2E_ENV=testnet\n${DOTENV}`), env);
    expect(env.E2E_ENV).toBe("staging");
    expect(env.DEPLOYER_PRIVATE_KEY).toBe("0xstaging");
  });

  it("on a local run, keeps a value the shell already set", () => {
    const env: Record<string, string | undefined> = { BESU_RPC_URL: "http://shell" };
    loadEnvFile(envFile(DOTENV), env, ["staging", "testnet"]);
    expect(env.BESU_RPC_URL).toBe("http://shell");
  });
});

describe("resolveStateFile", () => {
  it("keeps a local run's store", () => {
    vi.stubEnv("GENERATED_STATE_FILE", "");
    vi.stubEnv("E2E_ENV", "");
    expect(resolveStateFile("clpr")).toBe(path.join(PROJECT_DIR, "clpr/runtime/generated.json"));
  });

  it("gives an environment run a store of its own, so it never reads nor writes a local run's", () => {
    vi.stubEnv("GENERATED_STATE_FILE", "");
    vi.stubEnv("E2E_ENV", "staging");
    expect(resolveStateFile("clpr")).toBe(path.join(PROJECT_DIR, "clpr/runtime/env-staging/generated.json"));
  });

  it("lets GENERATED_STATE_FILE win", () => {
    vi.stubEnv("GENERATED_STATE_FILE", "/tmp/x.json");
    vi.stubEnv("E2E_ENV", "staging");
    expect(resolveStateFile("clpr")).toBe("/tmp/x.json");
  });
});
