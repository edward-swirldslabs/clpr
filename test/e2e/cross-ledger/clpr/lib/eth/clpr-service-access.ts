/**
 * clpr-service-access.ts
 *
 * How the config and manifest proofs of an Ethereum peer reach its ClprService.
 */

import type { ethers } from "ethers";
import type { BeaconApi } from "#clpr/eth/beacon-api.js";

/**
 * Data required to reach an Ethereum peer's ClprService and the chain that proves it: its beacon API,
 * its execution RPC and the service's address, with the label its logs and errors carry.
 */
export interface EthClprServiceAccess {
  beacon: BeaconApi;
  provider: ethers.JsonRpcProvider;
  service: string;
  label: string;
}
