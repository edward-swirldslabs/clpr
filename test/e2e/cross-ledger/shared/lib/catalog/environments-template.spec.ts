import { parse } from "dotenv";
import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, environmentVariables } from "#catalog/environments.js";
import { scopeVariables } from "../env-scope.js";
import { checkTemplates } from "./environments-check.js";
import { placeholderFor, renderEnvTemplate, templateFile } from "./environments-template.js";
import { FIXTURE_ENVIRONMENTS, useFixtureEnvironments } from "./environments.fixture.js";

useFixtureEnvironments();
const staging = FIXTURE_ENVIRONMENTS.staging!;
const testnet = FIXTURE_ENVIRONMENTS.testnet!;

describe("renderEnvTemplate", () => {
  const text = renderEnvTemplate(staging);
  const assignments = text.split("\n").filter((line) => /^[A-Z]/.test(line));

  it("prefixes every variable, and writes nothing unprefixed", () => {
    expect(assignments.length).toBeGreaterThan(0);
    expect(assignments.every((line) => line.startsWith("STAGING_"))).toBe(true);
  });

  it("lists each variable of the entry once", () => {
    const names = assignments.map((line) => line.slice("STAGING_".length, line.indexOf("=")));
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...environmentVariables(staging)].sort());
  });

  it("loads, under its prefix, as exactly the variables the entry names", () => {
    const loaded = scopeVariables(parse(text), "staging");
    expect(Object.keys(loaded).sort()).toEqual([...environmentVariables(staging)].sort());
    expect(Object.keys(scopeVariables(parse(text), undefined, ["staging"]))).toEqual([]);
  });

  it("holds placeholders and no value", () => {
    for (const line of assignments) expect(line.slice(line.indexOf("=") + 1)).toMatch(/^(0x)?<[^>]+>(:<[^>]+>)?$|^https:\/\/<host>:<port>$/);
  });

  it("is the same on every render, and one per environment", () => {
    expect(renderEnvTemplate(staging)).toBe(text);
    expect(renderEnvTemplate(testnet)).toContain("TESTNET_DEPLOYER_PRIVATE_KEY=");
    expect(renderEnvTemplate(testnet)).not.toContain("STAGING_");
  });

  it("names the run command and the generator, so nobody edits it by hand", () => {
    expect(text).toContain("npm run clpr:test -- --env staging");
    expect(text).toContain("npm run catalog:env-templates");
  });
});

describe("placeholderFor", () => {
  it.each([
    ["DEPLOYER_PRIVATE_KEY", "0x<private key>"],
    ["BESU_RPC_URL", "https://<host>:<port>"],
    ["HIERO_HAPI_PORT", "<host>:<port>"],
    ["MIRROR_GRPC_URL", "<host>:<port>"],
    ["HIERO_NODE_ACCOUNT_ID", "<shard.realm.num>"],
    ["BESU_CAIP_CHAIN_ID", "<CAIP-2 id>"],
    ["CLPR_SERVICE_BESU1_ADDRESS", "0x<address>"],
    ["DEMO_APP_ADDR", "0x<address>"],
    ["BESU1_HIERO1_CONNECTION_ID", "0x<id>"],
    ["SOMETHING_ELSE", "<value>"],
  ])("%s → %s", (name, placeholder) => {
    expect(placeholderFor(name)).toBe(placeholder);
  });
});

describe("checkTemplates", () => {
  const files = (overrides: Record<string, string | undefined> = {}) => (file: string) =>
    file in overrides ? overrides[file] : Object.values(ENVIRONMENTS).map((e) => [templateFile(e.id), renderEnvTemplate(e)] as const).find(([f]) => f === file)?.[1];

  it("passes when each file is what its entry renders", () => {
    expect(checkTemplates(files())).toEqual([]);
  });

  it("fails on a missing template, naming the command that writes it", () => {
    const found = checkTemplates(files({ [templateFile("staging")]: undefined }));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toMatch(/missing.*"staging".*npm run catalog:env-templates/);
    expect(found[0]!.file).toBe("docs/scenario-catalog/environments/staging.env.example");
  });

  it("fails on a template edited by hand", () => {
    const found = checkTemplates(files({ [templateFile("testnet")]: `${renderEnvTemplate(testnet)}TESTNET_EXTRA=1\n` }));
    expect(found.map((f) => f.message)).toEqual([expect.stringMatching(/out of date.*"testnet"/)]);
  });
});
