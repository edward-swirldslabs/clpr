/**
 * deploy-peer-verifier.ts <on> <for>  (stage 3 — deploy)
 *
 * Deploys on <on> what its connections to <for> need: the verifier of <for>'s proofs, picked from
 * the catalog's edge derivation, and the pair's contracts on <on> (clpr/lib/wiring/peer-verifier.ts).
 * <on>'s core must be deployed first.
 *
 * Usage: npx tsx clpr/scripts/deploy/deploy-peer-verifier.ts besu1 hiero1
 */

import "#shared/load-env.js";
import { initScriptLogging } from "#shared/log-router.js";
import { deployPeerVerifier } from "#clpr/wiring/peer-verifier.js";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("usage: deploy-peer-verifier.ts <on> <for>");
  process.exit(2);
}
const [on, peer] = args;
initScriptLogging("deploy", `deploy-peer-verifier-${on}-${peer}`);

deployPeerVerifier(on, peer, "clpr").catch((err) => {
  console.error(`deploy-peer-verifier ${on} ${peer} failed:`, err);
  process.exit(1);
});
