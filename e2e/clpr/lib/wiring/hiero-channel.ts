/**
 * A Hiero side's channel and connector, through yahcli: create-channel and create-connector, then the hbar the connector
 * pays inbound dispatch with. The operators are ordinary accounts, not the treasury, so they are throttled
 * as a real user is.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChannelSide } from "#shared/clpr-ids.js";
import { writeConnectorIdentity } from "#shared/connector-identity.js";
import { ensureHieroUserAccount, hieroUserPayer } from "#shared/hiero-user-accounts.js";
import { createChannelDialect, yahcli } from "#shared/yahcli.js";

/**
 * The channel id yahcli derives for a Hiero ledger's side `local` and its `peer`, which is Hiero's own derivation
 * (`generate-channel-identity`): what create-channel requires the id to be.
 */
export function yahcliChannelId(label: string, identity: { local: ChannelSide; peer: ChannelSide; salt: string }): string {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hiero-channel-id-")), "channel.json");
  yahcli(label, [
    "clpr", "generate-channel-identity",
    "--local-chain-id", identity.local.chainId,
    "--local-service", identity.local.serviceAddress,
    "--local-verifier", identity.local.verifier,
    "--peer-chain-id", identity.peer.chainId,
    "--peer-service", identity.peer.serviceAddress,
    "--peer-verifier", identity.peer.verifier,
    "--salt", identity.salt,
    "--out", out,
  ]);
  const { channelId } = JSON.parse(fs.readFileSync(out, "utf8")) as { channelId?: string };
  if (!channelId) throw new Error(`${label}: yahcli wrote no channelId to ${out}`);
  return channelId;
}

export interface HieroChannelCreation {
  /** Prefixes the yahcli log names. */
  logPrefix: string;
  channelId: string;
  salt: string;
  /** The verifier the peer's side of the channel id names. */
  peerVerifier: string;
  /** The system contract that checks the peer's proofs. */
  verifierContract: string;
  configProof: string;
  /** The peer's endpoint-manifest proof, which create-channel stores the peer's manifest from. */
  manifestProof?: string;
}

export async function createHieroChannel(channel: HieroChannelCreation): Promise<void> {
  const dialect = createChannelDialect();
  const manifestProofFlags = channel.manifestProof ? ["--endpoint-manifest-proof-hex", channel.manifestProof] : [];
  await ensureHieroUserAccount("channel-operator");
  yahcli(
    `${channel.logPrefix}create-channel`,
    [
      "clpr", dialect.createChannel,
      dialect.channelIdFlag, channel.channelId,
      "--salt", channel.salt,
      "--peer-verifier", channel.peerVerifier,
      "--verifier-contract", channel.verifierContract,
      "--config-proof-hex", channel.configProof,
      ...manifestProofFlags,
    ],
    { payer: hieroUserPayer("channel-operator") },
  );
}

export interface HieroConnectorCreation {
  logPrefix: string;
  channelId: string;
  /** The key the peer's side of the connector uses too, so both give the connector the same id for `salt`. */
  operatorKey: string;
  salt: string;
  /** The contract id of the connector contract, which authorizes the channel's outbound messages. */
  connectorContract: string;
}

/** create-connector, locking the connector's stake. */
export async function createHieroConnector(connector: HieroConnectorCreation): Promise<void> {
  const dialect = createChannelDialect();
  await ensureHieroUserAccount("connector-operator");
  yahcli(
    `${connector.logPrefix}create-connector`,
    [
      "clpr", "create-connector",
      "--identity", writeConnectorIdentity(connector.operatorKey, connector.salt),
      dialect.channelIdFlag, connector.channelId,
      "--connector-contract", connector.connectorContract,
      "--locked-stake", "100000000",
    ],
    { payer: hieroUserPayer("connector-operator") },
  );
}

/** The Hiero connector pays for inbound dispatch in hbar. */
export function fundHieroConnector(logPrefix: string, hieroId: string, connector: string): void {
  const fundHbar = process.env.PINGPONG_HIERO_FUND_HBAR ?? "1000";
  console.log(`${hieroId} connector ${connector}: ${fundHbar} hbar`);
  yahcli(`${logPrefix}fund-connector-${hieroId}`, ["accounts", "send", "--to", connector, "-d", "hbar", fundHbar]);
}
