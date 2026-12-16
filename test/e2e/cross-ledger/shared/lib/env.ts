/**
 * Persistence of GENERATED values (deployed addresses, connection/connector ids,
 * relay keys, …). Historically these were written into the user's `.env`; that
 * is now read-only config. `recordGenerated` writes the generated state store
 * instead (the flat `values` bucket, see shared/lib/state.ts) and mirrors onto
 * process.env for the current process. Readers pick them up via
 * `loadGeneratedIntoEnv` (TS) or the shell `source-generated` bridge.
 */

import { getValues, mergeValues } from "./state.js";
import { resolveStateFile, type Product } from "./paths.js";

function currentProduct(): Product {
  return "clpr";
}

/** Record generated key/values to the store and mirror onto process.env. */
export function recordGenerated(updates: Record<string, string>): void {
  mergeValues(resolveStateFile(currentProduct()), updates);
  for (const [key, value] of Object.entries(updates)) process.env[key] = value;
  console.log(`Recorded generated values: ${Object.keys(updates).join(", ")}`);
}

/** Bridge the generated store's flat values into process.env (readers see them). */
export function loadGeneratedIntoEnv(product?: Product): void {
  for (const [key, value] of Object.entries(getValues(resolveStateFile(product ?? currentProduct())))) {
    if (value !== undefined) process.env[key] = value;
  }
}

/**
 * The deployer keys set-env-vars.sh defaults to: the dev accounts the local
 * chains fund at genesis. env.spec.ts pins them to that script's values.
 */
export const DEV_KEY_DEFAULTS = {
  DEPLOYER_PRIVATE_KEY: "0x4c0883a69102937d6231471b5dbb6204fe512961708279f21a4b6f0aac5e3e5e",
} as const;

/**
 * Give each deployer key that is unset or blank its dev default, as
 * set-env-vars.sh does, so a vitest run that didn't source that script signs
 * with the same keys as setup. Call it after `.env` and the store are loaded:
 * a key either of them sets wins.
 */
export function applyDevKeyDefaults(): void {
  for (const [key, value] of Object.entries(DEV_KEY_DEFAULTS)) {
    if (!process.env[key]) process.env[key] = value;
  }
}
