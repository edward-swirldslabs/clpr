/**
 * QBFT contract mode (docs/test-catalog/clpr/verifier/qbft-contract-mode.md): what a source whose validators come
 * from a validator contract does that header mode can't, checked on the anchor the destination stores and, where the
 * destination shows them (a Solidity one), on the proofs of the bundles it processed.
 *
 *   QC1 — one write keeps fewer than a quorum of the set: the change is proven once, at its change block.
 *   QC2 — a write beside the set moves the contract's storage root: no change proven, the array re-proven, the anchor
 *         on the new root with the same set.
 *   QC3 — nothing changes: every bundle proves the contract's account alone, and the anchor stays.
 *
 * Each case starts settled, with the anchor on the contract's storage root at the head, so the bundles it reads
 * carry only what it did. Hiero shows no proof (its view follows the channel's writes in its block stream), so there
 * the cases check the anchor and the round trip, and count the changes the source's handle made between anchors.
 */

import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { EVENT_WAIT_TIMEOUT_MS, pollUntil, ROUND_TRIP_TIMEOUT_MS, rotationWaitMs, SETUP_TIMEOUT_MS } from "../helpers/app-harness.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet, type PingPong } from "../helpers/role-handles.js";
import { nativeRotationView, solidityRotationView, type RotationView, type TrustAnchor } from "../helpers/signer-rotation.js";
import {
  asContractSigners,
  changesIn,
  contractAnchorState,
  decodeContractBundle,
  quorumOf,
  type ContractAnchorState,
  type QbftContractSigners,
} from "../helpers/qbft-contract-signers.js";
import { setCommitment } from "../helpers/qbft-signers.js";

// A bundle waits for the relay's next cycle toward the destination: a few seconds each.
const ANCHOR_TIMEOUT_MS = EVENT_WAIT_TIMEOUT_MS;
// Settling sends one round trip and waits for the anchor to take what it proved.
const SETTLE_TIMEOUT_MS = ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS;

/** A destination's anchor, raw and as the state it holds. */
interface HeldAnchor {
  raw: TrustAnchor;
  state: ContractAnchorState;
}

bindCases("clpr/qbft-contract-mode", (b) => {
  // vitest takes a case's timeout before the handle exists, so it comes from the source's network fact.
  const WRITE_BUDGET_MS = rotationWaitMs(b.roles.source);
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let signers: QbftContractSigners;
  let pp: PingPong;
  let channelId: string;
  let view: RotationView;
  /** Whether the destination shows its bundles' proofs: a Solidity one does, in their submitBundle calldata. */
  let proofsShown: boolean;
  /** The destination's anchor when the case starts, settled. */
  let before: HeldAnchor;

  /** The destination's anchor for the channel now; fails on one that is not a contract-mode anchor. */
  async function anchorNow(): Promise<HeldAnchor> {
    const raw = await view.trustAnchor(channelId);
    const state = contractAnchorState(raw.anchor);
    if (!state) throw new Error(`${h.destination.network}'s anchor for ${h.source.network} is not a contract-mode anchor: ${raw.anchor.slice(0, 66)}…`);
    return { raw, state };
  }

  /** The anchor once it is at or after `block`. */
  const anchorFrom = (block: bigint) => pollUntil(`the anchor to reach block ${block}`, anchorNow, (a) => a.state.block >= block, ANCHOR_TIMEOUT_MS);

  async function roundTrip(label: string): Promise<void> {
    const ping = `PING:${b.tag}:${label}:${Date.now()}`;
    const pong = await pp.remote.replyTo(ping);
    expect(await (await pp.local.send(pp.remote, ping)).reply()).toEqual({ channelId, status: "SUCCESS", payload: pong });
    await view.sync();
  }

  /** The bundles the destination processed for the channel from `fromBlock` on. */
  const bundlesSince = (fromBlock: number) => view.processedBundles(channelId, fromBlock, signers);

  /** Each bundle's validator source, decoded from its proof; only where the destination shows proofs. */
  async function sourcesSince(fromBlock: number) {
    return (await bundlesSince(fromBlock)).map((x) => ({ at: x.block, ...decodeContractBundle(x.proof!) }));
  }

  /** The anchor implied by the source's state at its own block: the set and storage root there, the rest carried over. */
  async function expectImplied(after: HeldAnchor): Promise<void> {
    expect(after.raw.anchor, `the anchor with id ${after.raw.id}`).toBe(await signers.anchor(before.raw.anchor, after.raw.id));
  }

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    signers = asContractSigners(h.source.network, h.source.signers);
    pp = await h.source.pingPong(h.destination);
    channelId = pp.channelId;
    proofsShown = h.destination.service === "solidity";
    if (proofsShown) {
      view = solidityRotationView(b.facet<ClprEvmFacet>("destination", "evm"));
    } else {
      // Hiero shows the channel only through the writes it makes once the view exists: a round trip makes one.
      view = nativeRotationView();
      await roundTrip("view");
    }
  }, SETUP_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS);

  // Not a case: return the source to its starting set, best effort, so later suites and a re-run see every
  // signer again.
  afterAll(async () => {
    try {
      await signers?.restore();
    } catch (e) {
      console.warn(`[qbft-contract-mode] could not restore ${h.source.network}'s signers: ${(e as Error).message}`);
    }
  }, WRITE_BUDGET_MS + SETUP_TIMEOUT_MS);

  // Settle: a write from before the case (another suite's restore, say) is proven first.
  beforeEach(async () => {
    await view.sync();
    const root = await signers.storageRootAt();
    if ((await anchorNow()).state.validatorStorageRoot !== root) {
      await roundTrip("settle");
      await pollUntil("the anchor to take the contract's storage root at the head", anchorNow, (a) => a.state.validatorStorageRoot === root, ANCHOR_TIMEOUT_MS);
    }
    before = await anchorNow();
  }, SETTLE_TIMEOUT_MS);

  b.case(
    "QC1",
    async () => {
      const old = await signers.signersAt();
      const fromBlock = await view.nextBlock();
      const change = await signers.replaceQuorum();
      const next = await signers.signersAt(change.position);
      // The write's block is the change block, and no later block is sealed by a quorum of the old set.
      expect(await signers.signersAt(change.position - 1n), "the set in the state before the change block").toEqual(old);
      expect(next.filter((v) => old.includes(v)).length, `the members of ${old.join(",")} that ${next.join(",")} keeps`).toBeLessThan(quorumOf(old.length));

      await roundTrip("QC1");

      const after = await anchorFrom(change.position);
      expect(after.state.setCommitment, "the anchor's set").toBe(setCommitment(next));
      await expectImplied(after);
      const proving = (await bundlesSince(fromBlock)).map((x) => x.rotations).filter((n) => n > 0);
      expect(proving, "the bundles since the write prove the one change once").toEqual([1]);
      if (proofsShown) {
        const changes = (await sourcesSince(fromBlock)).flatMap(changesIn);
        expect(changes, "the changes the bundles' proofs carry, each at its block").toEqual([{ block: change.position, set: next }]);
      }
    },
    WRITE_BUDGET_MS + ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS,
  );

  b.case(
    "QC2",
    async () => {
      const set = await signers.signersAt();
      const fromBlock = await view.nextBlock();
      const write = await signers.writeBesideSet();
      // The write moved the storage root, and only that.
      expect(await signers.storageRootAt(write.position - 1n), "the storage root before the write").toBe(before.state.validatorStorageRoot);
      expect(await signers.storageRootAt(write.position), "the storage root after the write").not.toBe(before.state.validatorStorageRoot);
      expect(await signers.signersAt(write.position), "the set after the write").toEqual(set);

      await roundTrip("QC2");

      const after = await anchorFrom(write.position);
      expect(after.state.setCommitment, "the anchor's set").toBe(before.state.setCommitment);
      expect(after.state.validatorStorageRoot, "the anchor's storage root").not.toBe(before.state.validatorStorageRoot);
      await expectImplied(after);
      expect((await bundlesSince(fromBlock)).filter((x) => x.rotations > 0), "the bundles since the write that prove a change").toEqual([]);
      if (proofsShown) {
        const sources = await sourcesSince(fromBlock);
        expect(sources.flatMap((x) => x.hops), "the hops in the bundles since the write").toEqual([]);
        expect(sources.flatMap(changesIn), "the changes the bundles' proofs carry").toEqual([]);
        const first = sources.find((x) => x.block >= write.position);
        expect(first?.current, "the array the first bundle proven at or after the write proves").toEqual(set);
      }
    },
    WRITE_BUDGET_MS + ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS,
  );

  b.case(
    "QC3",
    async () => {
      const fromBlock = await view.nextBlock();

      await roundTrip("QC3");

      const after = await anchorNow();
      expect({ anchor: after.raw.anchor, id: after.raw.id }, "the anchor").toEqual({ anchor: before.raw.anchor, id: before.raw.id });
      // Nothing moved the contract meanwhile, or the bundles would have had to prove it.
      expect(await signers.storageRootAt(), "the contract's storage root at the head").toBe(before.state.validatorStorageRoot);
      if (proofsShown) {
        const sources = await sourcesSince(fromBlock);
        expect(sources.length, "the bundles the round trip took").toBeGreaterThan(0);
        for (const x of sources) {
          expect(x.hops, `the hops in the bundle at ${h.destination.network} block ${x.at}`).toEqual([]);
          expect(x.current, `the array proven in the bundle at ${h.destination.network} block ${x.at}`).toBeUndefined();
        }
      }
    },
    ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS,
  );
});
