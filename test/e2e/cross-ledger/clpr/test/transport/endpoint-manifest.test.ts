/**
 * CLPR endpoint manifest propagation (docs/test-catalog/clpr/transport/endpoint-manifest.md): what a
 * ledger publishes in its endpoint manifest reaches its peer's cached copy through ordinary bundles, and
 * a channel whose two sides hold each other's current manifest goes quiet.
 *
 *   - EM1: an owner's change to the source's manifest reaches the destination's cached copy through the
 *     bundle of a round trip.
 *   - EM2: the destination's verifier for a Hiero source accepts the proof of Hiero's manifest that
 *     Hiero's getEndpointManifest query returns, and reads that manifest out of it.
 *   - EM3: after a round trip, the destination's cached copy of a Hiero source's manifest is the version
 *     Hiero publishes.
 *   - EM4, that a quiet channel costs the Hiero source's node nothing, is in endpoint-manifest-quiet.test.ts.
 *
 * The round trips run between applications the binding deploys for itself (ClprEndpoint.pingPong).
 */

import { beforeAll, expect } from "vitest";
import { ethers } from "ethers";
import { getHieroVerifierAbi } from "#shared/abis.js";
import { requireEnv } from "#shared/chains.js";
import { frameHieroProofHexForV2 } from "#shared/hiero-v2-proof.js";
import { bindCases } from "#shared/catalog/runtime.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import {
  deliveryWaitMs,
  pollUntil,
  randomAddress,
  SETUP_TIMEOUT_MS,
  TX_CONFIRM_OVERHEAD_MS,
} from "../helpers/app-harness.js";
import { endpointsOf, framedHieroConfigProof, hieroManifestNow, manifestUpdateEntry } from "../helpers/ledger-state.js";
import {
  loadRoleHandles,
  type ClprEndpoint,
  type ClprEvmFacet,
  type HapiFacet,
  type PingPong,
} from "../helpers/role-handles.js";

// The destination applies the manifest from the bundle that carries the round trip: a ceiling, not an expected duration.
const ADVANCE_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 2_000;
// Each Hiero query is a yahcli run: a JVM start and a query to the node.
const HIERO_QUERY_TIMEOUT_MS = 120_000;

/** ClprTypes.VerifyFailed, which the verifiers revert with from a library and so don't list in their own ABI. */
const VERIFY_FAILED = new ethers.Interface(["error VerifyFailed(string reason)"]);

/** Why a call reverted, decoded against `iface` and VerifyFailed where the revert data allows. */
function revertReason(err: unknown, iface: ethers.Interface): string {
  const data = (err as { data?: string }).data;
  if (typeof data === "string" && data.length >= 10) {
    for (const candidate of [iface, VERIFY_FAILED]) {
      const parsed = candidate.parseError(data);
      if (parsed) return `${parsed.name}(${parsed.args.map(String).join(", ")})`;
    }
    return `revert data ${data}`;
  }
  return (err as Error).message.split("\n")[0];
}

/** One round trip from the source's application to the destination's, asserted as PP1 asserts it. */
async function roundTrip(pp: PingPong, tag: string, id: string): Promise<void> {
  const ping = `PING:${tag}:${id}:${Date.now()}`;
  const pong = await pp.remote.replyTo(ping);
  const sent = await pp.local.send(pp.remote, ping);
  expect(await sent.delivered()).toEqual({ channelId: pp.channelId, payload: ping });
  expect(await sent.reply()).toEqual({ channelId: pp.channelId, status: "SUCCESS", payload: pong });
}

bindCases("clpr/endpoint-manifest", (b) => {
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let pp: PingPong;
  /** EM1's delivery from the source, its reply's round trip, and the destination applying the source's proof. */
  const oneWayMs = deliveryWaitMs(b.roles.source);
  const roundTripMs = deliveryWaitMs(b.roles.source, b.roles.destination);
  const advanceMs = Math.max(ADVANCE_TIMEOUT_MS, oneWayMs);

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    pp = await h.source.pingPong(h.destination);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "EM1",
    async () => {
      const source = b.facet<ClprEvmFacet>("source", "evm");
      const sourceService = source.clprService();
      const localVersion = async (): Promise<bigint> => (await sourceService.getEndpointManifest.staticCall()).version;
      // Made before the change: on Hiero it sees the copy only as the channel's state changes from here on.
      const cachedCopy = h.destination.cachedManifestOf(h.source);

      const localBefore = await localVersion();
      const copyBefore = await cachedCopy();
      console.log(`[manifest-advance] before: source version ${localBefore}, destination's copy ${copyBefore?.version ?? "not seen yet"}`);

      // 1. A fresh registrant each run, so every run admits a new endpoint and advances the version again.
      const registrant = randomAddress();
      await source.write(sourceService, "updateEndpointManifest", [[manifestUpdateEntry(registrant, "10.0.0.99", 9999)], []]);
      try {
        const localAfter = await localVersion();
        expect(localAfter, "the source's manifest version rises").toBeGreaterThan(localBefore);

        // 2. A round trip: a bundle to the destination carries the proof of the source's new manifest.
        await roundTrip(pp, b.tag, "EM1");

        // 3. The destination's cached copy advances, to exactly the version the source now publishes.
        const copyAfter = await pollUntil(
          "the destination's cached copy of the source's manifest to reach the source's version",
          cachedCopy,
          (copy) => copy !== undefined && copy.version >= localAfter,
          advanceMs,
          POLL_INTERVAL_MS,
        );
        console.log(`[manifest-advance] after: destination's copy ${copyAfter?.version} (was ${copyBefore?.version ?? "not seen"})`);
        expect(copyAfter?.version).toBe(localAfter);
        expect(copyAfter?.endpoints, "the cached copy lists endpoints").toBeGreaterThan(0);
      } finally {
        // The endpoint answers nowhere: take it out, so no later case's relay dials it.
        await source.write(sourceService, "updateEndpointManifest", [[], [registrant]]);
      }
    },
    // The manifest change, arming and the send, the delivery and the reply, then the destination applying the proof.
    3 * TX_CONFIRM_OVERHEAD_MS + oneWayMs + roundTripMs + advanceMs,
  );

  b.case(
    "EM2",
    async () => {
      const destination = b.facet<ClprEvmFacet>("destination", "evm");
      const published = await hieroManifestNow(b.facet<HapiFacet>("source", "hapi").client);
      expect(published.finalized, "the source's manifest is finalized").toBe(true);

      // The verifier the destination's channel completed on.
      const verifierKey = definedPair(h.destination.network, h.source.network).sides[h.destination.network].verifierKeys?.HIERO_VERIFIER;
      if (!verifierKey) throw new Error(`${h.destination.network}: setup records no Hiero verifier for ${h.source.network}`);
      const verifier = destination.at(requireEnv(verifierKey), getHieroVerifierAbi());

      // The verifier checks proofs framed for it: Hiero's own config proof and the manifest proof it returned.
      const configProof = framedHieroConfigProof(b.facet<HapiFacet>("source", "hapi").client);
      const manifestProof = frameHieroProofHexForV2(published.proof);

      let returned: ethers.Result;
      try {
        returned = await verifier.verifyConfig.staticCall(configProof, ethers.ZeroHash, manifestProof);
      } catch (err) {
        expect.fail(`verifyConfig refused the proof of the source's manifest: ${revertReason(err, verifier.interface)}`);
      }
      const manifest = returned[7] as ethers.Result;
      console.log(`[manifest-proof] the verifier read version ${manifest.version} with ${manifest.endpoints.length} endpoint(s); the source publishes version ${published.version}`);
      expect.soft(manifest.version, "the version the source publishes").toBe(published.version);
      expect.soft(String(manifest.serviceAddress).toLowerCase(), "the source's service").toBe(published.serviceAddress);
      expect.soft(endpointsOf(manifest), "the endpoints the source publishes").toEqual(published.endpoints);
    },
    HIERO_QUERY_TIMEOUT_MS,
  );

  b.case(
    "EM3",
    async () => {
      const service = b.facet<ClprEvmFacet>("destination", "evm").clprService();
      const cachedCopy = (): Promise<ethers.Result> => service.getPeerEndpointManifest.staticCall(pp.channelId);
      // A round trip, so the destination has had a bundle from the source that could carry the manifest.
      await roundTrip(pp, b.tag, "EM3");
      const published = await hieroManifestNow(b.facet<HapiFacet>("source", "hapi").client);

      try {
        await pollUntil(
          "the destination's cached copy of the source's manifest to reach the source's version",
          cachedCopy,
          (copy) => copy.version >= published.version,
          ADVANCE_TIMEOUT_MS,
          POLL_INTERVAL_MS,
        );
      } catch {
        // The assertions below say what the copy holds instead.
      }
      const cached = await cachedCopy();
      console.log(
        `[manifest-catch-up] the source publishes version ${published.version} (${published.endpoints.length} endpoint(s)); ` +
          `the destination's copy is version ${cached.version} (${cached.endpoints.length} endpoint(s))`,
      );
      expect(cached.version, "the destination's copy is at the version the source publishes").toBe(published.version);
      expect.soft(endpointsOf(cached), "the destination's copy lists the endpoints the source publishes").toEqual(published.endpoints);
    },
    // The round trip, the source's manifest query, then the destination applying it.
    2 * TX_CONFIRM_OVERHEAD_MS + 2 * roundTripMs + HIERO_QUERY_TIMEOUT_MS + ADVANCE_TIMEOUT_MS,
  );
});
