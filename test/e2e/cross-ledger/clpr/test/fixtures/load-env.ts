// Vitest setup file: load the user's read-only .env config for CLPR (root .env,
// or clpr/.env if present), then bridge the generated state store's values into
// process.env so fixtures/tests see deployed addresses, connection ids, etc.
// With E2E_ENV set (--env <id>) only that environment's prefixed variables are loaded (shared/lib/env-scope.ts).
// Deployer keys neither sets take set-env-vars.sh's dev defaults, on a local run.
import { loadDefaultEnv, selectedEnvironment } from "#shared/env-scope.js";
import { applyDevKeyDefaults, loadGeneratedIntoEnv } from "#shared/env.js";

loadDefaultEnv("clpr");
// An external environment (E2E_ENV) is fully described by its prefixed .env variables: a store left over
// from a local run must not shadow them, and a key it leaves out fails the preflight instead of signing
// with a dev key.
if (!selectedEnvironment()) {
  loadGeneratedIntoEnv("clpr");
  applyDevKeyDefaults();
}
