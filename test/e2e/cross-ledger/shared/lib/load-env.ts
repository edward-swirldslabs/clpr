/**
 * Side-effect import for the setup and stage scripts (`import "#shared/load-env.js"`): load the run's `.env`
 * the way the tests do (shared/lib/env-scope.ts), so a registered environment's prefixed variables never
 * reach a local stage.
 *
 * A stage deploys, initializes or wires, so it runs against the local networks only. E2E_ENV selects an
 * external environment, which only the test runners run against (they set E2E_ENV_RUNNER); a stage started
 * with E2E_ENV set stops here, before it reads that environment's endpoints and keys. set-env-vars.sh stops
 * the shell stages the same way.
 */

import { loadDefaultEnv, selectedEnvironment } from "./env-scope.js";

const environment = selectedEnvironment();
if (environment && process.env.E2E_ENV_RUNNER !== "1") {
  throw new Error(
    `E2E_ENV=${environment} selects an external environment, which only the test runners run against ` +
      `(npm run <product>:test -- --env ${environment}). Unset E2E_ENV to run this stage locally.`,
  );
}
loadDefaultEnv();
