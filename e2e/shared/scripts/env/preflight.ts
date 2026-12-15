/**
 * `tsx shared/scripts/env/preflight.ts <product>`: the preflight of a run against the external environment
 * E2E_ENV names (shared/lib/env-preflight.ts). It loads that environment's prefixed variables as the tests do,
 * prints each problem, and exits 1 when there is one, so the test runner stops before any test.
 */

import { getEnvironment } from "#catalog/environments.js";
import { loadDefaultEnv, selectedEnvironment } from "#shared/env-scope.js";
import { httpRpc, preflight, preflightNetworks } from "#shared/env-preflight.js";
import type { Product } from "#shared/paths.js";

const product = process.argv[2];
if (product !== "clpr") {
  console.error("usage: preflight.ts clpr   (with E2E_ENV=<environment>)");
  process.exit(2);
}
const id = selectedEnvironment();
if (!id) {
  console.error("preflight: E2E_ENV names no environment: run with --env <id>");
  process.exit(2);
}
const env = getEnvironment(id);
loadDefaultEnv(product as Product);

console.log(`preflight: ${product} against ${env.id} (${preflightNetworks(env, product as Product).join(", ")})`);
const problems = await preflight(env, product as Product, process.env, httpRpc());
for (const p of problems) console.log(`  ✗ [${p.check}] ${p.message}`);
console.log("  - not checked yet: whether each connection is active");
if (problems.length > 0) {
  console.log(`preflight: ${problems.length} problem(s); fix them in your .env before the run (template: docs/scenario-catalog/environments/${env.id}.env.example)`);
  process.exit(1);
}
console.log("preflight: ok");
