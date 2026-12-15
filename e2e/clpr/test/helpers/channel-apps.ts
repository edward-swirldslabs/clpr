/**
 * Ping-pong applications on any named channel between two CLPR endpoints: what `ClprEndpoint.pingPong`
 * gives on `main`, for a dedicated channel too. Each endpoint hosts its own kind of application
 * (pingpong-apps.ts): an armed E2EApplication with the Solidity ClprService, the echoing PingPong
 * fixture on Hiero. An application is deployed once per test file for each channel and network, so a
 * file shares a channel's applications with no other suite.
 */

import { MAIN_CHANNEL, type Channel } from "./channels.js";
import { armedApp, echoApp, type PingPongApp } from "./pingpong-apps.js";
import type { ClprEndpoint, PingPong } from "./role-handles.js";

/** `endpoint`'s application on `channel`. */
function host(endpoint: ClprEndpoint, channel: Channel): Promise<PingPongApp> {
  const evm = endpoint.evm;
  if (!evm) throw new Error(`[clpr] ${endpoint.network}: an endpoint's applications need its JSON-RPC interface`);
  return endpoint.service === "solidity" ? armedApp(evm.client, channel) : echoApp(evm.client, channel);
}

/** The ping-pong applications on the channel `name` (default `main`) between `local` and `remote`. */
export async function channelPingPong(local: ClprEndpoint, remote: ClprEndpoint, name: string = MAIN_CHANNEL): Promise<PingPong> {
  return pingPongOn(local, remote, local.channel(remote, name));
}

/** The ping-pong applications on `channel` between `local` and `remote`, a channel setup did not record too. */
export async function pingPongOn(local: ClprEndpoint, remote: ClprEndpoint, channel: Channel): Promise<PingPong> {
  const [own, peer] = await Promise.all([host(local, channel), host(remote, channel)]);
  return { channelId: channel.id, local: own, remote: peer };
}
