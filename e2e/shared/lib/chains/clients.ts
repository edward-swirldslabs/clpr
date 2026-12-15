import { getNetworkDef } from "#catalog/networks.js";
import { interfacesOf } from "../catalog/facts.js";
import { BeaconClient } from "./beacon.js";
import { EvmClient } from "./evm.js";
import { HieroEvmClient } from "./hiero-evm.js";
import { HieroHapiClient } from "./hiero-hapi.js";

/** A network's chain clients: one per interface it exposes. */
export interface NetworkClients {
  evm?: EvmClient;
  hapi?: HieroHapiClient;
  beacon?: BeaconClient;
}

/**
 * The chain clients for a catalog network, one per interface it exposes (`interfacesOf`). The EVM
 * client follows the network's `vm` fact, since the quirks belong to the EVM, not to the network.
 */
export function chainClients(networkId: string): NetworkClients {
  const def = getNetworkDef(networkId);
  const clients: NetworkClients = {};
  for (const iface of interfacesOf(def)) {
    switch (iface) {
      case "evm":
        clients.evm = def.facts.vm === "evm/hiero" ? new HieroEvmClient(def) : new EvmClient(def);
        break;
      case "hapi":
        clients.hapi = new HieroHapiClient(def);
        break;
      case "beacon":
        clients.beacon = new BeaconClient(def);
        break;
      default: {
        const unhandled: never = iface;
        throw new Error(`${networkId}: no chain client for interface "${String(unhandled)}"`);
      }
    }
  }
  return clients;
}
