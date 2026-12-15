/**
 * The shape of an EVM ↔ EVM ping-pong pair that setup wired, as the helpers that take a
 * chain's ClprService and E2EApplication read it.
 *
 * On each chain:
 *   - `MockClprConnector` is the registered connector (authorises sends, pays for inbound execution
 *     from its native balance);
 *   - `E2EApplication` is the message endpoint: `send()` emits a ping, `onClprMessage` records inbound
 *     and returns the configured pong, `onClprResponse` records the reply.
 */

import type { ethers } from "ethers";
import { getE2eApplicationAbi } from "#shared/abis.js";

// getE2eApplicationAbi is centralized in shared/lib/abis.ts; re-exported here for this fixture's importers.
export { getE2eApplicationAbi };

export interface PingPongChain {
  /** Cosmetic label used in scenario error messages (e.g. "besu1"). */
  name: string;
  provider: ethers.JsonRpcProvider;
  /** ethers.Signer (not just Wallet), so callers can wrap it in a NonceManager for back-to-back sends. */
  signer: ethers.Signer;
  /** ClprService address on this chain. */
  serviceAddress: string;
  /** E2EApplication address on this chain. */
  appAddress: string;
  /** E2EApplication contract handle (typed via getE2eApplicationAbi()). */
  app: ethers.Contract;
  /** Shared connection id (symmetric across both chains). */
  connectionId: string;
  /** Shared connector id (`bytes`, keccak-derived). */
  connectorId: string;
}

export interface PingPongFixture {
  /** Which wired connection the pair is. */
  scenario: string;
  besu: PingPongChain;
  besu2: PingPongChain;
}
