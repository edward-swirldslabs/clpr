/**
 * How CLPR wires the direct pairs the topology templates generate (catalog/topologies.ts), for the
 * planner (shared/lib/scenarios/planner.ts): through the wiring primitives, through a pair's own
 * setup scripts, or not at all. The primitives wire a pair when they handle both networks' cores
 * (networks.ts) and a verifier wiring checks each side's proofs (verifiers.ts).
 *
 * `plan.ts wiring` prints what a run wires on the primitives, which setup exports as CLPR_WIRING:
 *
 *   core <network> <evm|hiero>         each core, in the order its pairs first name it, then the rest
 *   pair <a> <b> <channel>=<id key>,…  each pair, with the channels its instances open, `main` first
 *   relay <release> <on> <peer> <signing key var> <service key> <rpc url> <chain id> <proof type>
 *         <peer chain id key> <peer proof type> <id key>,…
 *                                    each relay a generated pair installs, how it reads its peer's
 *                                    bundles, and the channels it serves
 *
 * The overrides' relays are installed and wired by their own functions in shared/scripts/.
 */

import type { PairWiring, ProductWiring, WiredPair } from "#shared/scenarios/types.js";
import { getNetworkDef } from "#catalog/networks.js";
import { catalogOrder } from "#catalog/topologies.js";
import { coreKeys, familyOf, onPrimitives, relayNetwork, relayPeer } from "./networks.js";
import { definedPair, overrideOf, relaysOf } from "./pairs.js";
import { HIERO_VERIFIERS, SOLIDITY_VERIFIERS, verifierOn } from "./verifiers.js";

/**
 * The pairs wired by setup scripts of their own instead of the primitives (under clpr/scripts/), and a
 * network whose presence stops stage-tasks.sh from running them. None today.
 */
const SCRIPTED: readonly { pair: readonly [string, string]; unless?: string }[] = [];

/**
 * Pairs the primitives can wire but that carry nothing yet, and why: wiring one would put cases in the plan that fail.
 * Delete the entry once its cause is fixed upstream.
 */
const BLOCKED: readonly { pair: readonly [string, string]; reason: string }[] = [];

const samePair = (pair: readonly [string, string], a: string, b: string) =>
  (pair[0] === a && pair[1] === b) || (pair[0] === b && pair[1] === a);

/** Why `on` can't check `peer`'s proofs through the primitives, or undefined when it can. */
function verifierGap(on: string, peer: string): string | undefined {
  const verifier = verifierOn(on, peer);
  const wired: Record<ReturnType<typeof familyOf>, (v: typeof verifier) => boolean> = {
    evm: (v) => !!SOLIDITY_VERIFIERS[v],
    hiero: (v) => !!HIERO_VERIFIERS[v],
  };
  return wired[familyOf(on)](verifier) ? undefined : `no wiring for the ${verifier} verifier on ${on} (clpr/lib/wiring/verifiers.ts)`;
}

export const CLPR_WIRING: ProductWiring = {
  pair(a, b, networks): PairWiring {
    const scripted = SCRIPTED.find((s) => samePair(s.pair, a, b));
    if (scripted) {
      if (scripted.unless && networks.includes(scripted.unless)) return { unwired: `its setup scripts don't run with ${scripted.unless} up` };
      return "scripts";
    }
    const blocked = BLOCKED.find((entry) => samePair(entry.pair, a, b));
    if (blocked) return { unwired: blocked.reason };
    const gap = verifierGap(a, b) ?? verifierGap(b, a);
    if (gap) return { unwired: gap };
    const outside = [a, b].find((id) => !onPrimitives(id));
    if (outside) return { unwired: `the wiring primitives deploy no CLPR core on ${outside} (vm ${getNetworkDef(outside).facts.vm})` };
    return "primitives";
  },

  describe(pairs: readonly WiredPair[], networks: readonly string[]): string[] {
    const isEndpoint = (id: string) => (getNetworkDef(id).facts.role ?? []).includes("clpr/endpoint");
    const cores = [
      ...new Set([...pairs.flatMap((p) => [p.a, p.b]), ...catalogOrder(networks).filter((id) => isEndpoint(id) && onPrimitives(id))]),
    ];
    const lines = cores.map((id) => `core ${id} ${familyOf(id)}`);
    const relays: string[] = [];
    for (const { a, b, channels } of pairs) {
      const pair = definedPair(a, b);
      const missing = channels.filter((name) => !pair.channels.some((c) => c.name === name));
      if (missing.length > 0) throw new Error(`${a}↔${b}: no channel defined for ${missing.join(", ")} (clpr/lib/wiring/pairs.ts)`);
      const opened = pair.channels.filter((c) => channels.includes(c.name));
      lines.push(`pair ${a} ${b} ${opened.map((c) => `${c.name}=${c.idKey}`).join(",")}`);
      if (overrideOf(a, b)) continue;
      const run = { ...pair, channels: opened };
      for (const [on, peer] of [[a, b], [b, a]]) {
        if (familyOf(on) !== "evm") continue;
        const target = relayNetwork(on);
        const source = relayPeer(peer);
        for (const relay of new Map(relaysOf(run, on).map((r) => [r.release, r])).values()) {
          relays.push(
            [
              "relay", relay.release, on, peer, relay.signingKeyKey, coreKeys(on).clprService,
              target.rpcUrl, target.chainId, target.proofType, source.chainIdKey, source.proofType,
              opened.map((c) => c.idKey).join(","),
              ...(getNetworkDef(on).relayHopCap === undefined ? [] : [getNetworkDef(on).relayHopCap]),
            ].join(" "),
          );
        }
      }
    }
    return [...lines, ...relays];
  },
};
