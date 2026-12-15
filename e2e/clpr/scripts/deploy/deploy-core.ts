/**
 * deploy-core.ts <network>  (stage 3 — deploy)
 *
 * Deploys the network's CLPR core and records it (clpr/lib/wiring/core.ts). A network whose CLPR
 * service is native has nothing to deploy.
 *
 * Usage: npx tsx clpr/scripts/deploy/deploy-core.ts besu1
 */

import "#shared/load-env.js";
import { initScriptLogging } from "#shared/log-router.js";
import { deployCore } from "#clpr/wiring/core.js";

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("usage: deploy-core.ts <network>");
  process.exit(2);
}
const [network] = args;
initScriptLogging("deploy", `deploy-core-${network}`);

deployCore(network).catch((err) => {
  console.error(`deploy-core ${network} failed:`, err);
  process.exit(1);
});
