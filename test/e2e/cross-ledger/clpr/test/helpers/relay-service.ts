/**
 * The relays that serve a ledger, and what each one's resolved configuration says it serves.
 *
 * A manifest is service-wide: every admitted endpoint is offered for every channel, so a relay a peer
 * dials must serve every channel of its ClprService. A relay that serves a channel only if it is
 * listed answers an unlisted channel's sync with an empty reply, which the dialer counts as a success,
 * so the channel slows down at random and nothing fails.
 */

import YAML from "yaml";
import { kubectlOutput } from "#shared/k8s.js";
import { relaysOf, wiredPairsOf, type RelaySide } from "#clpr/wiring/pairs.js";

/** The relays that serve `ledger` on the pairs the run wired, one per signing key. */
export function relaysOfLedger(ledger: string): RelaySide[] {
  const relays = wiredPairsOf(ledger).flatMap((pair) => relaysOf(pair, ledger));
  return relays.filter((relay, i) => relays.findIndex((r) => r.signingKeyKey === relay.signingKeyKey) === i);
}

/** The channel ids the run opened on `ledger`, from the state setup recorded. */
export function channelIdsOfLedger(ledger: string): string[] {
  return wiredPairsOf(ledger)
    .flatMap((pair) => pair.channels.map((c) => process.env[c.idKey]))
    .filter((id): id is string => !!id);
}

/**
 * Whether the relay configuration `relayYaml` serves every channel of the ClprService at
 * `serviceAddress`: it discovers channels, or it lists each of `channelIds`.
 */
export function servesEveryChannel(relayYaml: string, serviceAddress: string, channelIds: readonly string[]): boolean {
  const config = YAML.parse(relayYaml) as { clprServices?: { serviceAddress?: string; discoverChannels?: boolean; predefinedChannels?: string[] }[] };
  const service = config.clprServices?.find((s) => s.serviceAddress?.toLowerCase() === serviceAddress.toLowerCase());
  if (!service) return false;
  if (service.discoverChannels === true) return true;
  const listed = new Set((service.predefinedChannels ?? []).map((id) => id.toLowerCase()));
  return channelIds.every((id) => listed.has(id.toLowerCase()));
}

/** The resolved configuration of the relay `release`, from its ConfigMap. */
export function liveRelayYaml(release: string): string {
  return kubectlOutput([
    "get",
    "configmap",
    `${release}-clpr-evm-endpoint`,
    "--namespace",
    process.env.NAMESPACE ?? "default",
    "--request-timeout=30s",
    "-o",
    String.raw`jsonpath={.data.relay\.yaml}`,
  ]);
}
