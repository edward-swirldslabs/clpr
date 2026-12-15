/**
 * init-core.ts <network>  (stage 4 — init)
 *
 * Initializes the network's CLPR service, and registers the relays that serve it on the selected
 * pairs (clpr/lib/wiring/core.ts). SCENARIO_NETWORKS names the selected networks; unset, every
 * network in the catalog counts as selected.
 *
 * Usage: npx tsx clpr/scripts/init/init-core.ts besu1
 */

import "#shared/load-env.js";
import { NETWORKS } from "#catalog/networks.js";
import { initScriptLogging } from "#shared/log-router.js";
import { initCore } from "#clpr/wiring/core.js";

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("usage: init-core.ts <network>");
  process.exit(2);
}
const [network] = args;
initScriptLogging("init", `init-core-${network}`);

const networks = (process.env.SCENARIO_NETWORKS ?? Object.keys(NETWORKS).join(" ")).split(/[\s,]+/).filter(Boolean);
initCore(network, networks).catch((err) => {
  console.error(`init-core ${network} failed:`, err);
  process.exit(1);
});
