/**
 * The network catalog moved to catalog/networks.ts, next to the capability registry its facts use.
 * This re-export keeps existing imports working.
 */

export { NETWORKS, getNetworkDef, jsonRpcOf, resolveNetworks } from "#catalog/networks.js";
