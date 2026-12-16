/**
 * `catalog:check` for the external-environment registry (catalog/environments.ts): what the type can't
 * say. Each finding names the guide section that says how to fix it.
 */

import { ENVIRONMENTS, networkVariables, type ExternalEnvironment } from "#catalog/environments.js";
import { envPrefix } from "../env-scope.js";
import { externalNodeFacts, isRegistered, type FactSet } from "./facts.js";
import type { Axis } from "#catalog/capabilities.js";
import { NETWORKS } from "#catalog/networks.js";
import type { Finding } from "./check.js";
import { renderEnvTemplate, templateFile } from "./environments-template.js";

const FILE = "catalog/environments.ts";
const GUIDE = "docs/scenario-catalog/README.md#adding-an-external-environment";

/** A network id every key builder turns into a valid variable name. */
const NETWORK_ID = /^[a-z][a-z0-9]*$/;

/** The findings across `environments`, which default to the registry. */
export function checkEnvironments(environments: readonly ExternalEnvironment[] = Object.values(ENVIRONMENTS)): Finding[] {
  const findings: Finding[] = [];
  const error = (message: string) => findings.push({ level: "error", check: "environments", file: FILE, message, guide: GUIDE });

  const prefixes = new Map<string, string>();
  for (const env of environments) {
    let prefix: string;
    try {
      prefix = envPrefix(env.id);
    } catch (e) {
      error(`environment "${env.id}": ${(e as Error).message}`);
      continue;
    }
    // The ids are the registry's keys, so they are unique; the prefixes must not capture each other's variables.
    for (const [otherId, other] of prefixes) {
      if (prefix.startsWith(other) || other.startsWith(prefix)) {
        error(`environments "${env.id}" and "${otherId}": prefix ${prefix} and ${other} overlap, so each would load the other's variables (TESTNET_ and TESTNET_EU_)`);
      }
    }
    prefixes.set(env.id, prefix);

    for (const [name, networks] of networkVariables(env)) {
      if (networks.length > 1) error(`environment "${env.id}": networks ${networks.join(", ")} all name the variable ${name}`);
    }

    for (const [id, network] of Object.entries(env.networks)) {
      // Key builders upper-case a network id into variable names (CLPR_SERVICE_BESU1_ADDRESS), and CLPR's doesn't
      // replace any other character: only lowercase letters and digits, after a letter, make a valid name in all of them.
      if (!NETWORK_ID.test(id)) {
        error(`environment "${env.id}", network "${id}": a network id is lowercase letters and digits, starting with a letter, so that every key builder makes a valid variable name of it`);
      }
      // The test code reaches a network by its id, through catalog/networks.ts: the same id must be the same kind of network.
      const local = NETWORKS[id];
      if (local && local.type !== network.type) {
        error(`environment "${env.id}", network ${id}: it is ${network.type} here but ${local.type} in catalog/networks.ts, whose client the tests use for it`);
      }
      const facts: FactSet = externalNodeFacts(env, network);
      for (const [axis, values] of Object.entries(facts) as [Axis, readonly string[]][]) {
        for (const value of values) {
          if (!isRegistered(axis, value)) error(`environment "${env.id}", network ${id}: unregistered capability ${axis}:${value} (catalog/capabilities.ts)`);
        }
      }
    }

    for (const c of env.connections) {
      for (const endpoint of c.endpoints) {
        if (!(endpoint in env.networks)) error(`environment "${env.id}": connection ${c.name} names ${endpoint}, which is not one of its networks`);
      }
    }
  }
  return findings;
}

/**
 * The findings for the `.env` templates (docs/scenario-catalog/environments/<id>.env.example): one that is missing, or that
 * differs from what its registry entry renders. `read` gives a file's text, or undefined when it doesn't exist.
 */
export function checkTemplates(
  read: (file: string) => string | undefined,
  environments: readonly ExternalEnvironment[] = Object.values(ENVIRONMENTS),
): Finding[] {
  const findings: Finding[] = [];
  for (const env of environments) {
    const file = templateFile(env.id);
    const found = read(file);
    if (found === renderEnvTemplate(env)) continue;
    findings.push({
      level: "error",
      check: "environments",
      file,
      message: `${found === undefined ? "missing" : "out of date"}: the .env template of environment "${env.id}" must match its registry entry; run npm run catalog:env-templates`,
      guide: GUIDE,
    });
  }
  return findings;
}
