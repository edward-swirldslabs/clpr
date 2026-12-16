/**
 * Centralized path resolution for the whole repo.
 *
 * Every script/helper imports from here instead of hand-rolling
 * `__dirname`-relative math, so moving files around the tree does not break
 * path resolution. The repo root is found by walking up to the nearest
 * `package.json`, which is stable regardless of where the importing file lives.
 *
 * Two clearly separated stores (see also shared/lib/state.ts):
 *   - the user's read-only `.env` (config)          -> resolveEnvFile()
 *   - the tooling-written generated runtime store    -> resolveStateFile()
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

export type Product = "clpr";

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Repo root (package.json) not found walking up from ${startDir}`);
    }
    dir = parent;
  }
}

/** Absolute path to the repo root (the single-package root that holds package.json). */
export const PROJECT_DIR = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

/** Shared fixtures (Solo props, wraps, genesis output, yahcli config, …). */
export const SHARED_FIXTURES_DIR = path.join(PROJECT_DIR, "shared", "fixtures");

/** The mono-repo this harness is a directory of (the directory above PROJECT_DIR). */
export const MONOREPO_DIR = path.resolve(PROJECT_DIR, "..", "..", ".."); // the harness is test/e2e/cross-ledger/

/** Siblings that are directories of the mono-repo, by repo name: the run builds them in place. */
export const IN_REPO_SIBLINGS: Readonly<Record<string, string>> = {
  "clpr-smart-contracts": "ledgers/evm",
  "clpr-evm-endpoint": "core/endpoint",
};

/**
 * Sibling repo directory (e.g. clpr-smart-contracts), overridable per repo via env. An in-repo
 * sibling is its mono-repo directory; any other is cloned next to the mono-repo.
 */
export function siblingDir(repoName: string, overrideEnv?: string): string {
  const override = overrideEnv ? process.env[overrideEnv] : undefined;
  if (override && override.length > 0) return path.resolve(override);
  const inRepo = IN_REPO_SIBLINGS[repoName];
  return inRepo ? path.join(MONOREPO_DIR, inRepo) : path.resolve(MONOREPO_DIR, "..", repoName);
}

/** The Hiero network's source checkout: $HIERO_DIR, else hiero-consensus-node next to the mono-repo. */
export function hieroDir(): string {
  return siblingDir("hiero-consensus-node", "HIERO_DIR");
}

/**
 * The user's READ-ONLY config file. Precedence:
 *   1. $ENV_FILE (explicit override)
 *   2. <root>/<product>/.env   (optional per-product split)
 *   3. <root>/.env             (single shared default)
 * Tooling never writes this file.
 */
export function resolveEnvFile(product?: Product): string {
  if (process.env.ENV_FILE) return path.resolve(process.env.ENV_FILE);
  if (product) {
    const perProduct = path.join(PROJECT_DIR, product, ".env");
    if (fs.existsSync(perProduct)) return perProduct;
  }
  return path.join(PROJECT_DIR, ".env");
}

/** Per-product runtime directory (generated store + logs). Gitignored. */
export function runtimeDir(product: Product): string {
  return path.join(PROJECT_DIR, product, "runtime");
}

/** Shared runtime dir (gitignored) for cross-product generated artifacts. */
export const SHARED_RUNTIME_DIR = path.join(PROJECT_DIR, "shared", "runtime");

/**
 * yahcli working directory (holds the generated payer keys under localhost/keys).
 * Set by set-env-vars.sh as $YAHCLI_DIR; falls back to shared/runtime/yahcli.
 */
export function yahcliDir(): string {
  return process.env.YAHCLI_DIR ?? path.join(SHARED_RUNTIME_DIR, "yahcli");
}

/**
 * The tooling-WRITTEN generated runtime store (deployed addresses, connection
 * ids, …). Never the user's `.env`. Overridable via $GENERATED_STATE_FILE.
 * A run against an external environment (E2E_ENV) has a store of its own,
 * `<product>/runtime/env-<id>/generated.json`, so it never reads nor writes a
 * local run's.
 */
export function resolveStateFile(product: Product): string {
  if (process.env.GENERATED_STATE_FILE) return path.resolve(process.env.GENERATED_STATE_FILE);
  const env = environmentIdOf(process.env.E2E_ENV);
  if (env) return path.join(runtimeDir(product), `env-${env}`, "generated.json");
  return path.join(runtimeDir(product), "generated.json");
}

/** An external environment's id: lowercase letters, digits and dashes, starting with a letter. */
export const ENVIRONMENT_ID = /^[a-z][a-z0-9-]*$/;

/**
 * The environment id `raw` (E2E_ENV) selects: undefined when it is unset or blank, a local run. Throws on an id
 * that can't be one, before it reaches a path or a variable prefix. helpers.sh's env_selected mirrors it.
 */
export function environmentIdOf(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  if (!id) return undefined;
  if (!ENVIRONMENT_ID.test(id)) {
    throw new Error(`invalid environment id "${id}": use lowercase letters, digits and dashes, starting with a letter`);
  }
  return id;
}

/** Per-product runtime log directory. Overridable via $RUN_LOGS_DIR. */
export function resolveRunLogsDir(product: Product): string {
  if (process.env.RUN_LOGS_DIR) return path.resolve(process.env.RUN_LOGS_DIR);
  return path.join(runtimeDir(product), "logs");
}
