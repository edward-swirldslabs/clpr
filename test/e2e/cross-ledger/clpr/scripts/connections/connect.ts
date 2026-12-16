/**
 * connect.ts <a> <b>  (stage 5 — connections)
 *
 * Opens the pair's channels and connectors on both networks, then funds the connectors
 * (clpr/lib/wiring/connect.ts). Both networks' cores, verifiers and contracts must be deployed, and
 * their services initialized.
 *
 * Usage: npx tsx clpr/scripts/connections/connect.ts besu1 hiero1
 */

import "#shared/load-env.js";
import { initScriptLogging } from "#shared/log-router.js";
import { connect } from "#clpr/wiring/connect.js";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("usage: connect.ts <a> <b>");
  process.exit(2);
}
const [a, b] = args;
initScriptLogging("connections", `connect-${a}-${b}`);

connect(a, b).catch((err) => {
  console.error(`connect ${a} ${b} failed:`, err);
  process.exit(1);
});
