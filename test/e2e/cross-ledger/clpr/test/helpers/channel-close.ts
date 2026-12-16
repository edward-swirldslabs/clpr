/**
 * Closing CLPR channels, and following their status.
 *
 *   - With the Solidity ClprService: `deleteChannel` (owner-only), `getChannel` for the current status,
 *     and the `ChannelStatusChanged` event the service emits for every hop.
 *   - On Hiero: the privileged ClprCloseChannel transaction, through yahcli on the network's HAPI
 *     connection. Hiero has no channel query: its statuses come from its block stream (hiero-channel.ts).
 *
 * The operations a case bound to either kind of endpoint calls (`closedChannel`, `sendOnChannel`,
 * `closeAgain`) take its handle and branch on its service here.
 */

import type { ethers } from "ethers";
import type { HieroHapiClient } from "#shared/chains/hiero-hapi.js";
import { ADMIN_PAYER } from "#shared/yahcli.js";
import { addressBytes, fixtureAbi, logsOf, pollUntil, utf8Hex } from "./app-harness.js";
import type { Channel } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { connectionStatusName } from "./connection-lifecycle.js";
import { hieroClprTxn, type HieroClprOutcome } from "./hiero-clpr.js";
import type { PingPongApp } from "./pingpong-apps.js";
import type { ClprEndpoint } from "./role-handles.js";

/** A channel's statuses, in the only order they may be taken. */
export const CHANNEL_LIFECYCLE: readonly string[] = ["ACTIVE", "CLOSING", "DRAINED", "CLOSED"];

/** The channel's status on an endpoint with the Solidity ClprService, by name. */
export async function evmChannelStatus(evm: ClprEvmFacet, channelId: string): Promise<string> {
  // getChannel isn't a view (it delegatecalls into ChannelLogic), so it is read with an eth_call.
  return connectionStatusName((await evm.clprService().getChannel.staticCall(channelId)).status);
}

/** Poll the channel's status on an endpoint with the Solidity ClprService until it is one of `wanted`. */
export function waitForEvmChannelStatus(evm: ClprEvmFacet, channelId: string, wanted: readonly string[], timeoutMs: number): Promise<string> {
  return pollUntil(
    `${evm.network} channel ${channelId} to reach ${wanted.join("|")}`,
    () => evmChannelStatus(evm, channelId),
    (status) => wanted.includes(status),
    timeoutMs,
  );
}

/** The statuses the service's ChannelStatusChanged events report for the channel from `fromBlock` on, one per hop. */
export async function evmStatusHops(evm: ClprEvmFacet, channelId: string, fromBlock: number): Promise<string[]> {
  const service = evm.clprService();
  const logs = await service.queryFilter(service.filters.ChannelStatusChanged(channelId), fromBlock);
  return logs.map((log) => connectionStatusName((log as ethers.EventLog).args.newStatus));
}

/** The statuses the ChannelStatusChanged events in a write's receipt report. */
export function statusHopsIn(evm: ClprEvmFacet, receipt: ethers.TransactionReceipt): string[] {
  return logsOf(receipt, evm.clprService(), "ChannelStatusChanged").map((e) => connectionStatusName(e.args.newStatus));
}

/** Submit ClprDeleteChannel for `channel` on `client`'s network. It is privileged by design, so the treasury pays. */
export function closeOverHapi(client: HieroHapiClient, channel: Channel, label: string): Promise<HieroClprOutcome> {
  return hieroClprTxn(label, "delete-channel", ["--channel-id", channel.id], { payer: ADMIN_PAYER, network: client.hapi.yahcliNetwork });
}

/**
 * The channel `closer` closes to `peer`. Closing is permanent, so each side of a pair closes a channel of
 * its own, which no other area uses: `close-from-hiero` when the closer is Hiero, `close-from-besu`
 * when it has the Solidity ClprService.
 */
export function closedChannel(closer: ClprEndpoint, peer: ClprEndpoint): Channel {
  return closer.channel(peer, closer.service === "hiero" ? "close-from-hiero" : "close-from-besu");
}

/** How an endpoint answered a send on a channel. */
export interface SendOutcome {
  refused: boolean;
  /** The reason the ledger gives, where it gives one: the revert the Solidity ClprService names. */
  code?: string;
}

function evmOf(endpoint: ClprEndpoint): ClprEvmFacet {
  if (!endpoint.evm) throw new Error(`[channel-close] ${endpoint.network}: this needs its JSON-RPC interface`);
  return endpoint.evm;
}

/**
 * Send on `channel` from `endpoint` to `target`, the peer's application. The Solidity ClprService is
 * asked with an eth_call of sendMessage, so nothing is sent, and its revert is named. On Hiero, `app`,
 * the endpoint's PingPong application (channel-apps.ts), sends: the revert reaches the caller without
 * data, so only the failed status is read.
 */
export async function sendOnChannel(endpoint: ClprEndpoint, channel: Channel, app: PingPongApp, target: PingPongApp): Promise<SendOutcome> {
  const evm = evmOf(endpoint);
  const args = [channel.id, channel.connectorId, addressBytes(target.address), utf8Hex(`after close ${Date.now()}`)];
  if (endpoint.service === "solidity") {
    try {
      await evm.clprService().sendMessage.staticCall(...args);
      return { refused: false };
    } catch (err) {
      const e = err as { code?: string; revert?: { name: string } | null };
      if (e.code !== "CALL_EXCEPTION") throw err;
      return { refused: true, code: e.revert?.name };
    }
  }
  const pingPong = evm.at(app.address, fixtureAbi("PingPong"));
  const attempt = await evm.client.attempt(pingPong.getFunction("serve"), args, { gas: "appCall" });
  return { refused: !attempt.ok };
}

/**
 * Ask `endpoint` to close `channel` again: what it answers. The Solidity ClprService is asked with an
 * eth_call of deleteChannel (from the track, its owner on a deployer track), so nothing changes if it
 * would accept: its revert's name, or SUCCESS. On Hiero, ClprCloseChannel is submitted, by the
 * treasury: its response code.
 */
export async function closeAgain(endpoint: ClprEndpoint, channel: Channel, label: string): Promise<string> {
  if (endpoint.service === "solidity") {
    try {
      await evmOf(endpoint).clprService().deleteChannel.staticCall(channel.id);
      return "SUCCESS";
    } catch (err) {
      const e = err as { code?: string; revert?: { name: string } | null };
      if (e.code !== "CALL_EXCEPTION") throw err;
      return e.revert?.name ?? "an unnamed revert";
    }
  }
  if (!endpoint.hapi) throw new Error(`[channel-close] ${endpoint.network}: closing on Hiero needs its HAPI interface`);
  return (await closeOverHapi(endpoint.hapi.client, channel, label)).code;
}
