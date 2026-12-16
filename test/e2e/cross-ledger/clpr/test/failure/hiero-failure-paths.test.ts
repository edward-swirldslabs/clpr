/**
 * Failure paths of CLPR transactions and replies on Hiero (docs/test-catalog/clpr/failure/hiero-failure-paths.md).
 *
 * Each rejection is sent through yahcli on the bound Hiero network, from its user payer (above
 * 0.0.1000), and asserted by the code its handler returns (helpers/hiero-failure.ts). The cases
 * that name a channel or connector setup created there replay setup's own channel id or connector
 * identity, so they are rejected before any state changes. The rest use fresh identities: a
 * random channel id, or connectors of this file's own on that channel.
 *
 * The bindings run in the order they first appear, each standing alone:
 *   - {hiero}: the transactions, HP2, HP4–HP6, HP8, HP10–HP14 and HP17. HP11 creates a connector whose
 *     contract can't pay, HP13 tries to delete it from another account, and HP17 deletes it. HP13 and
 *     HP17 create it themselves first where HP11 hasn't, so neither depends on HP11 running before it.
 *   - {source, destination}: the replies Hiero sends a Solidity sender, HP15 and HP16, each through
 *     a connector of its own.
 *
 * Not covered, because no handler returns them: CLPR_CHAIN_ID_IMMUTABLE, CLPR_INVALID_CONNECTOR_ADDRESS
 * and CLPR_INVALID_ENDPOINT_SIGNATURE. Closing a closed channel (CLPR_INVALID_CHANNEL_STATUS) belongs to
 * the channel-close cases.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { deliveryWaitMs, roundTripTimeoutMs, SETUP_TIMEOUT_MS, utf8Hex } from "../helpers/app-harness.js";
import { randomId, randomTarget, ReplyStatus, sendingApp, type SendingApp } from "../helpers/failure-apps.js";
import { connectorIdentity, createConnectorOn, type ConnectorIdentity } from "../helpers/failure-connectors.js";
import {
  HieroClprSession,
  SYSTEM_ACCOUNT_MAX,
  unfundedContract,
  wiredChannelOn,
  type CreateConnectorOverrides,
  type SubmitOptions,
  type WiredChannel,
} from "../helpers/hiero-failure.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet, type HapiFacet } from "../helpers/role-handles.js";

// One yahcli call starts a JVM and waits for a receipt.
const CASE_TIMEOUT_MS = 120_000;

/** Submit `yahcli clpr <subcommand> <args>` through `session`, and require it to end with `code`. */
async function expectCode(
  session: HieroClprSession,
  code: string,
  subcommand: string,
  args: string[],
  opts?: SubmitOptions,
): Promise<void> {
  const outcome = await session.submit(subcommand, args, opts);
  expect(outcome.code, `yahcli clpr ${subcommand} output:\n${outcome.output.slice(-3000)}`).toBe(code);
}

bindCases("clpr/hiero-failure-paths", (b) => {
  // A reply between the binding's networks takes as long as the slowest of them takes to deliver.
  const replyWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let h: { hiero: ClprEndpoint; source: ClprEndpoint; destination: ClprEndpoint };

  // {hiero}
  let hiero: HieroClprSession;
  /** The channel setup created on the Hiero network, with its connector. */
  let shared: WiredChannel;
  /** A connector contract that can't pay: an application holding no hbar. */
  let unfunded: string;
  /** This file's connector on the shared channel: rejected until valid, then deleted. */
  const own = connectorIdentity();
  /** Whether it is created on this binding. */
  let ownCreated = false;
  /** Submit through the Hiero network's payer, and require `code`. */
  const onHiero = (code: string, subcommand: string, args: string[], opts?: SubmitOptions) =>
    expectCode(hiero, code, subcommand, args, opts);

  // {source, destination}
  /** The application on the source that sends and gets the replies. */
  let sender: SendingApp;
  /** The source-side contract of the connectors the cases create there. */
  let sourceConnectorContract: string;

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    if ("hiero" in b.roles) {
      hiero = new HieroClprSession(b.facet<HapiFacet>("hiero", "hapi"));
      // A user-level CLPR transaction must not run as a system account.
      expect(Number(hiero.payer), "the Hiero payer must be a user account").toBeGreaterThan(SYSTEM_ACCOUNT_MAX);
      shared = wiredChannelOn(h.hiero.network);
      const contract = await unfundedContract(b.facet<ClprEvmFacet>("hiero", "evm"));
      expect(contract.balance, "the connector contract must hold no hbar").toBe(0n);
      unfunded = contract.contractId;
    } else {
      const src = b.facet<ClprEvmFacet>("source", "evm");
      sender = await sendingApp(src);
      sourceConnectorContract = await (await src.deployClprContract("MockClprConnector")).getAddress();
    }
  }, SETUP_TIMEOUT_MS);

  // ─── Channels ───────────────────────────────────────────────────────────────

  b.case(
    "HP2",
    async () => {
      await onHiero("CLPR_CHANNEL_ALREADY_EXISTS", hiero.dialect.createChannel, hiero.createChannelArgs(shared.id, shared.verifier));
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "HP4",
    async () => {
      // An ordinary account, not a verifier contract.
      const notAVerifier = hiero.createChannelArgs(randomId(), shared.verifier, { verifier: hiero.payerAccount });
      await onHiero("CLPR_INVALID_VERIFIER_CONTRACT", hiero.dialect.createChannel, notAVerifier);
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "HP5",
    async () => {
      // A random id, so a regression that lets the call through can't close a channel anyone uses.
      await onHiero("AUTHORIZATION_FAILED", "delete-channel", ["--channel-id", randomId()]);
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "HP6",
    async () => {
      // Closing a channel is privileged by design: the treasury pays.
      await onHiero("CLPR_CHANNEL_NOT_FOUND", "delete-channel", ["--channel-id", randomId()], { asTreasury: true });
    },
    CASE_TIMEOUT_MS,
  );

  // ─── Connectors ─────────────────────────────────────────────────────────────

  b.case(
    "HP8",
    async () => {
      const replayed = connectorIdentity(shared.operator, shared.salt);
      expect(replayed.id, "the connector setup created on the channel").toBe(shared.connectorId);
      await onHiero("CLPR_CONNECTOR_ALREADY_EXISTS", "create-connector", hiero.createConnectorArgs(shared.id, replayed, unfunded));
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "HP10",
    async () => {
      await onHiero("CLPR_CHANNEL_NOT_FOUND", "create-connector", hiero.createConnectorArgs(randomId(), connectorIdentity(), unfunded));
    },
    CASE_TIMEOUT_MS,
  );

  /** create-connector arguments for this file's connector, backed by `contract`. */
  const createOwnArgs = (contract: string, overrides?: CreateConnectorOverrides) => hiero.createConnectorArgs(shared.id, own, contract, overrides);
  const createOwn = async () => {
    await onHiero("SUCCESS", "create-connector", createOwnArgs(unfunded));
    ownCreated = true;
  };
  /** This file's connector created, as HP11 leaves it: a case that acts on it doesn't depend on HP11 running before it. */
  const ownLive = async () => {
    if (!ownCreated) await createOwn();
  };

  b.case(
    "HP11",
    async () => {
      // An ordinary account, not a contract.
      await onHiero("CLPR_INVALID_CONNECTOR_CONTRACT", "create-connector", createOwnArgs(hiero.payerAccount));
      await onHiero("CLPR_INSUFFICIENT_STAKE", "create-connector", createOwnArgs(unfunded, { stake: "1" }));
      // A rejection leaves the connector id unclaimed, so the same connector is then created.
      await createOwn();
    },
    2 * CASE_TIMEOUT_MS,
  );

  b.case(
    "HP12",
    async () => {
      await onHiero("CLPR_CONNECTOR_NOT_FOUND", "delete-connector", hiero.deleteConnectorArgs(shared.id, randomId()));
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "HP13",
    async () => {
      await ownLive();
      // Deleting requires the admin key: a key that is present but unsigned fails signature
      // verification, not CLPR_CONNECTOR_UNAUTHORIZED (HP14).
      const intruder = await hiero.createUserAccount("clpr-e2e hiero-failure intruder");
      expect(Number(intruder)).toBeGreaterThan(SYSTEM_ACCOUNT_MAX);
      const deletion = hiero.deleteConnectorArgs(shared.id, own.id, hiero.account(intruder));
      await onHiero("INVALID_SIGNATURE", "delete-connector", deletion, { payer: intruder });
    },
    // Up to one submit for the connector, then the account and the deletion.
    3 * CASE_TIMEOUT_MS,
  );

  b.case(
    "HP14",
    async () => {
      // create-connector accepts an empty admin key, so this connector (and its stake) can never be
      // deleted: the only way to reach CLPR_CONNECTOR_UNAUTHORIZED.
      const c = connectorIdentity();
      await hiero.withEmptyAdminKey((adminKey) =>
        onHiero("SUCCESS", "create-connector", hiero.createConnectorArgs(shared.id, c, unfunded, { adminKey })),
      );
      await onHiero("CLPR_CONNECTOR_UNAUTHORIZED", "delete-connector", hiero.deleteConnectorArgs(shared.id, c.id));
    },
    2 * CASE_TIMEOUT_MS,
  );

  b.case(
    "HP17",
    async () => {
      await ownLive();
      await onHiero("SUCCESS", "delete-connector", hiero.deleteConnectorArgs(shared.id, own.id));
    },
    // Up to one submit for the connector, then the deletion.
    2 * CASE_TIMEOUT_MS,
  );

  // ─── Replies from Hiero to a Solidity sender ────────────────────────────────

  /** Send one message on `channelId` through connector `c`, require the source to queue it, and return the status of its reply. */
  async function replyStatusThrough(channelId: string, c: ConnectorIdentity): Promise<bigint> {
    const sent = await sender.send(channelId, c.id, randomTarget(), utf8Hex("hiero-failure-paths"));
    expect(sent.messageId, "the source's ClprService must emit MessageQueued").toBeDefined();
    return sent.replyStatus(replyWaitMs);
  }

  b.case(
    "HP15",
    async () => {
      const channelId = h.source.channel(h.destination).id;
      const c = connectorIdentity();
      await createConnectorOn(b.facet<ClprEvmFacet>("source", "evm"), channelId, c, { contract: sourceConnectorContract });
      expect(await replyStatusThrough(channelId, c)).toBe(ReplyStatus.CONNECTOR_NOT_FOUND);
    },
    roundTripMs,
  );

  b.case(
    "HP16",
    async () => {
      // A connector both ledgers have, whose contract on Hiero holds no hbar.
      const destination = new HieroClprSession(b.facet<HapiFacet>("destination", "hapi"));
      const contract = await unfundedContract(b.facet<ClprEvmFacet>("destination", "evm"));
      expect(contract.balance, "the connector contract must hold no hbar").toBe(0n);
      // One key and salt give the connector the same id on both ledgers.
      const channelId = h.source.channel(h.destination).id;
      const c = connectorIdentity();
      await expectCode(destination, "SUCCESS", "create-connector", destination.createConnectorArgs(channelId, c, contract.contractId));
      await createConnectorOn(b.facet<ClprEvmFacet>("source", "evm"), channelId, c, { contract: sourceConnectorContract });

      expect(await replyStatusThrough(channelId, c)).toBe(ReplyStatus.CONNECTOR_UNDERFUNDED);
    },
    // Deploying the contract and a yahcli call, then the round trip.
    SETUP_TIMEOUT_MS + CASE_TIMEOUT_MS + roundTripMs,
  );
});
