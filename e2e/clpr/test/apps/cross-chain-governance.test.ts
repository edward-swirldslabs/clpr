/**
 * CLPR cross-chain governance (docs/test-catalog/clpr/apps/cross-chain-governance.md): GovernanceProposer
 * on the source collects votes (QUORUM = 2, and more for than against) and dispatches a proposal;
 * GovernanceExecutor on the destination runs target.call(callData), here GovernanceCounter.increment, and
 * reverts ProposalExecutionFailed if the call fails. Each binding of a source and a destination deploys
 * its own proposer, executor and counter (fixtures/contracts/src/Governance.sol) on the pair's main
 * channel; GV2, bound to a source alone, deploys a proposer of its own that dispatches nothing.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  roundTripTimeoutMs,
  ReplyStatus,
  SETUP_TIMEOUT_MS,
  addressBytes,
  logsOf,
  pollUntil,
  randomAddress,
  revertOf,
  sameAddress,
  waitForContractEvent,
} from "../helpers/app-harness.js";
import { fixtureCallData, unusedChannelId, type Contract, type EventLog } from "../helpers/apps.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const FILE = "Governance";

/** The call a proposal makes on the counter. */
const increment = (): string => fixtureCallData(FILE, "GovernanceCounter", "increment");

bindCases("clpr/cross-chain-governance", (b) => {
  // Waits for messages between the binding's networks: as long as the slowest of them takes to deliver.
  const eventWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let src: ClprEvmFacet;
  // A binding with a destination: the proposer on the source, and the executor and counter on the destination.
  let dst: ClprEvmFacet;
  let proposer: Contract;
  let voteProxy: Contract;
  let executor: Contract;
  let counter: Contract;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination?: ClprEndpoint }>(b);
    src = b.facet<ClprEvmFacet>("source", "evm");
    if (!h.destination) return;
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    const channel = h.source.channel(h.destination);
    counter = await dst.deployFixture(FILE, "GovernanceCounter");
    executor = await dst.deployFixture(FILE, "GovernanceExecutor", [dst.serviceAddress]);
    proposer = await src.deployFixture(FILE, "GovernanceProposer", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await executor.getAddress()),
    ]);
    voteProxy = await src.deployFixture(FILE, "GovernanceVoteProxy");
  }, SETUP_TIMEOUT_MS);

  const count = async (): Promise<bigint> => (await counter.count()) as bigint;

  async function propose(on: Contract, target: string, callData: string, description: string): Promise<bigint> {
    const receipt = await src.write(on, "createProposal", [target, callData, description]);
    const [created] = logsOf(receipt, on, "ProposalCreated");
    expect(created, "GovernanceProposer must emit ProposalCreated").toBeDefined();
    return created!.args.proposalId as bigint;
  }

  /** Two for-votes: the sender's and the proxy contract's (a second msg.sender without a funded key). */
  async function reachQuorum(proposalId: bigint): Promise<void> {
    await src.write(proposer, "vote", [proposalId, true]);
    await src.write(voteProxy, "vote", [await proposer.getAddress(), proposalId, true]);
  }

  async function dispatch(proposalId: bigint): Promise<{ messageId: bigint; reply: () => Promise<EventLog> }> {
    const srcFrom = await src.nextBlock();
    const receipt = await src.write(proposer, "dispatch", [proposalId]);
    const [dispatched] = logsOf(receipt, proposer, "ProposalDispatched");
    expect(dispatched, "GovernanceProposer must emit ProposalDispatched").toBeDefined();
    const messageId = dispatched!.args.messageId as bigint;
    return {
      messageId,
      reply: () => waitForContractEvent(proposer, "ResponseObserved", srcFrom, (log) => log.args.messageId === messageId, eventWaitMs),
    };
  }

  b.case(
    "GV1",
    async () => {
      const counterAddress = await counter.getAddress();
      const countBefore = await count();
      const dstFrom = await dst.nextBlock();

      const incrementData = increment();
      const proposalId = await propose(proposer, counterAddress, incrementData, `increment the counter on ${dst.network}`);
      const stored = await proposer.proposals(proposalId);
      expect(sameAddress(String(stored.target), counterAddress)).toBe(true);
      expect(stored.callData).toBe(incrementData);
      expect(stored.dispatched).toBe(false);

      await reachQuorum(proposalId);
      expect((await proposer.proposals(proposalId)).forVotes).toBe(2n);

      const { reply } = await dispatch(proposalId);
      expect((await proposer.proposals(proposalId)).dispatched).toBe(true);

      const executed = await waitForContractEvent(executor, "ProposalExecuted", dstFrom, (log) => log.args.proposalId === proposalId, eventWaitMs);
      expect(sameAddress(String(executed.args.target), counterAddress)).toBe(true);
      expect(executed.args.success).toBe(true);
      // A read can trail the receipt that emitted ProposalExecuted.
      await pollUntil(`counter incremented on ${dst.network}`, count, (c) => c === countBefore + 1n, eventWaitMs);

      expect((await reply()).args.status).toBe(ReplyStatus.SUCCESS);

      const again = await revertOf(proposer.dispatch.staticCall(proposalId));
      expect(again.name).toBe("AlreadyDispatched");
      expect(again.args?.[0]).toBe(proposalId);
    },
    roundTripMs + SETUP_TIMEOUT_MS / 2,
  );

  b.case(
    "GV2",
    async () => {
      // A proposer of the case's own. It never dispatches, so the channel, connector and executor it
      // names are placeholders, and so is its proposal's target.
      const own = await src.deployFixture(FILE, "GovernanceProposer", [
        src.serviceAddress,
        unusedChannelId(),
        unusedChannelId(),
        addressBytes(randomAddress()),
      ]);
      const proposalId = await propose(own, randomAddress(), increment(), "never reaches quorum");

      await src.write(own, "vote", [proposalId, true]);

      const repeated = await revertOf(own.vote.staticCall(proposalId, true));
      expect(repeated.name).toBe("AlreadyVoted");
      expect(sameAddress(String(repeated.args?.[0]), src.sender)).toBe(true);
      expect(repeated.args?.[1]).toBe(proposalId);

      const early = await revertOf(own.dispatch.staticCall(proposalId));
      expect(early.name).toBe("QuorumNotMet");
      expect(early.args?.[0]).toBe(proposalId);
      expect((await own.proposals(proposalId)).dispatched).toBe(false);
    },
    SETUP_TIMEOUT_MS,
  );

  b.case(
    "GV3",
    async () => {
      const countBefore = await count();
      // The counter has no function with this selector and no fallback, so the executor's target.call fails.
      const proposalId = await propose(proposer, await counter.getAddress(), "0xdeadbeef", "calls a function that does not exist");
      await reachQuorum(proposalId);

      const { reply } = await dispatch(proposalId);

      expect(
        (await reply()).args.status,
        "GovernanceExecutor reverts ProposalExecutionFailed, which CLPR reports as APPLICATION_ERROR",
      ).toBe(ReplyStatus.APPLICATION_ERROR);
      expect(await count()).toBe(countBefore);
      expect((await proposer.proposals(proposalId)).dispatched, "a failed execution is not retried").toBe(true);
    },
    roundTripMs + SETUP_TIMEOUT_MS / 2,
  );
});
