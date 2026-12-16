import type { NetworkDef } from "#catalog/networks.js";

/**
 * A network's Beacon Node API: where the harness reaches its consensus layer. Only the URL, which the catalog
 * entry's `beacon` names: the reads themselves belong to the product that needs them (CLPR's are in
 * clpr/lib/eth/beacon-api.ts), and the catalog engine, which builds this client, never imports product code.
 */
export class BeaconClient {
  readonly network: string;
  /** The API's base URL, e.g. `http://localhost:5052`. */
  readonly url: string;

  constructor(def: NetworkDef, env: NodeJS.ProcessEnv = process.env) {
    if (!def.beacon) throw new Error(`${def.id} exposes no Beacon Node API`);
    this.network = def.id;
    this.url = env[def.beacon.urlEnv] ?? def.beacon.default;
  }
}
