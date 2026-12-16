/**
 * Environment scoping for the `.env`: one file holds the variables of every external environment
 * a developer uses, each under the environment's prefix (`STAGING_DEPLOYER_PRIVATE_KEY`).
 *
 * A run selects an environment with `E2E_ENV=<id>` (the `--env <id>` flag of the test runners):
 *   - it loads the `<ID>_`-prefixed variables from the shell and the `.env`, with the prefix
 *     stripped, so tests read the names a local run reads (`DEPLOYER_PRIVATE_KEY`);
 *   - it ignores every unprefixed variable the `.env` holds.
 * A run with no environment loads the `.env` as it is, minus the variables of every environment
 * in the registry (catalog/environments.ts), so a testnet key can't reach a local run.
 *
 * set-env-vars.sh does the same for shell stages (`scoped_env_lines` in helpers.sh).
 */

import * as fs from "node:fs";
import { parse } from "dotenv";
import { environmentIds } from "#catalog/environments.js";
import { ENVIRONMENT_ID, environmentIdOf, resolveEnvFile, type Product } from "./paths.js";

/** The variable that selects the environment: set by `--env <id>`, read by every loader. */
export const ENV_SELECTOR = "E2E_ENV";

/** The prefix of an environment's variables: `staging` → `STAGING_`, `testnet-eu` → `TESTNET_EU_`. */
export function envPrefix(id: string): string {
  if (!ENVIRONMENT_ID.test(id)) {
    throw new Error(
      `invalid environment id "${id}": use lowercase letters, digits and dashes, starting with a letter`,
    );
  }
  return `${id.toUpperCase().replace(/-/g, "_")}_`;
}

/** The environment this run selected, or undefined on a local run. */
export function selectedEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return environmentIdOf(env[ENV_SELECTOR]);
}

/**
 * The variables a run with `id` sees among `vars`: only the `id`-prefixed ones, prefix stripped.
 * With no `id`, all of them but those prefixed by one of `otherIds`.
 */
export function scopeVariables(
  vars: Readonly<Record<string, string | undefined>>,
  id: string | undefined,
  otherIds: readonly string[] = [],
): Record<string, string> {
  const scoped: Record<string, string> = {};
  if (id !== undefined) {
    const prefix = envPrefix(id);
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined && key.startsWith(prefix) && key.length > prefix.length) {
        scoped[key.slice(prefix.length)] = value;
      }
    }
    return scoped;
  }
  const foreign = otherIds.map(envPrefix);
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined && !foreign.some((prefix) => key.startsWith(prefix))) scoped[key] = value;
  }
  return scoped;
}

/**
 * Load an env file into `env` for the selected environment.
 *   - External run: the file's prefixed variables, then the shell's, both over an unprefixed shell
 *     variable of the same name. Nothing unprefixed comes from the file.
 *   - Local run: the file's variables that `env` doesn't set (dotenv's rule).
 */
export function loadEnvFile(
  file: string,
  env: Record<string, string | undefined> = process.env,
  otherIds: readonly string[] = [],
): void {
  const id = selectedEnvironment(env);
  // Only the shell or --env selects an environment: a file that sets E2E_ENV, or <PREFIX>E2E_ENV, would switch a run
  // nobody asked to switch, past set-env-vars.sh's guard.
  const fromFile = fs.existsSync(file) ? withoutSelector(scopeVariables(parse(fs.readFileSync(file)), id, otherIds)) : {};
  if (id === undefined) {
    for (const [key, value] of Object.entries(fromFile)) {
      if (env[key] === undefined) env[key] = value;
    }
    return;
  }
  Object.assign(env, fromFile, withoutSelector(scopeVariables(env, id)));
}

/** `vars` without the environment selector. */
function withoutSelector(vars: Record<string, string>): Record<string, string> {
  const { [ENV_SELECTOR]: _selector, ...rest } = vars;
  return rest;
}

let defaultLoaded = false;

/**
 * Load the run's `.env` (resolveEnvFile) once per process. Every module that needs it calls this,
 * so the first call decides and a later one can't re-apply the file over values the state store set.
 * A local run leaves out every registered environment's variables.
 */
export function loadDefaultEnv(product?: Product): void {
  if (defaultLoaded) return;
  defaultLoaded = true;
  loadEnvFile(resolveEnvFile(product), process.env, environmentIds());
}
