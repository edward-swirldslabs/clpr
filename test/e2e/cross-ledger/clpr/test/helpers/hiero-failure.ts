/**
 * Hiero's CLPR transactions as the failure-path cases submit them: `yahcli clpr <subcommand>` against
 * the bound Hiero network, paid by the user account its native API pays with (catalog/networks.ts,
 * `hapi.payer`), with the code each one ends with returned rather than thrown.
 *
 * Also what setup left on that network for the cases to replay: a channel it created there with
 * another endpoint, that channel's connector, and the key and salt the connector was created with.
 * Their state keys come from the wiring tables (clpr/lib/wiring/pairs.ts).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { getNetworkDef, NETWORKS } from "#catalog/networks.js";
import { requireEnv, resolveHieroContractId } from "#shared/chains.js";
import { formatAccountId, parseAccountId } from "#shared/chains/hiero.js";
import { resolvePayer } from "#shared/chains/hiero-hapi.js";
import { writeConnectorIdentity } from "#shared/connector-identity.js";
import { yahcliDir } from "#shared/paths.js";
import { withProcessLock } from "#shared/process-lock.js";
import {
  ADMIN_PAYER,
  clprSupportsEndpointManifest,
  createChannelDialect,
  SYSTEM_ACCOUNT_MAX,
  type CreateChannelDialect,
} from "#shared/yahcli.js";
import { deployerKey } from "#clpr/wiring/networks.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import { hieroVerifier } from "#clpr/wiring/verifiers.js";
import { MAIN_CHANNEL } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { OperatorKey, type ConnectorIdentity } from "./failure-connectors.js";
import { hieroClprTxn, type HieroClprOutcome } from "./hiero-clpr.js";
import type { HapiFacet } from "./role-handles.js";

export { SYSTEM_ACCOUNT_MAX };

/** The stake a connector locks on Hiero, in tinybars (1 hbar): at least clpr.minLockedStake, which Hiero defaults to 1 hbar. */
export const HIERO_MIN_STAKE_TINYBARS = "100000000";

/** Key{key_list: {}}: a valid proto Key that no signature can satisfy. */
const EMPTY_KEY_LIST = Uint8Array.of(0x32, 0x00);

/** A channel setup created on a Hiero network, and the key and salt setup created its connector with. */
export interface WiredChannel {
  /** The endpoint at its other end. */
  peer: string;
  id: string;
  connectorId: string;
  /** The salt its connector's id was derived with. */
  salt: string;
  /** The key its connector was created with: the peer's deployer key. */
  operator: OperatorKey;
  /** The verifier system contract the Hiero network checks the peer's proofs with. */
  verifier: string;
}

/**
 * The main channel setup created between `hiero` and another endpoint: the first, in catalog
 * order, whose id the state store records.
 */
export function wiredChannelOn(hiero: string): WiredChannel {
  const peers = Object.keys(NETWORKS).filter((id) => id !== hiero && (getNetworkDef(id).facts.role ?? []).includes("clpr/endpoint"));
  for (const peer of peers) {
    let main;
    try {
      main = definedPair(hiero, peer).channels.find((c) => c.name === MAIN_CHANNEL);
    } catch {
      continue; // no pair of these two is defined
    }
    const id = main && process.env[main.idKey];
    if (!main || !id) continue;
    if (!main.salt?.key) throw new Error(`[clpr] ${hiero}↔${peer}: its main channel records no salt (clpr/lib/wiring/pairs.ts)`);
    return {
      peer,
      id: id.toLowerCase(),
      connectorId: requireEnv(main.connectorIdKey).toLowerCase(),
      salt: requireEnv(main.salt.key),
      operator: new OperatorKey(deployerKey(peer)),
      verifier: hieroVerifier(hiero, peer).systemContract,
    };
  }
  throw new Error(`[clpr] ${hiero}: the state store records no main channel between it and another endpoint`);
}

/**
 * A connector contract that can't pay: an application deployed on the Hiero network's EVM, holding no
 * hbar. Its contract id, and the balance it was found with.
 */
export async function unfundedContract(evm: ClprEvmFacet): Promise<{ contractId: string; balance: bigint }> {
  const app = await evm.deployFixture("PingPong", "PingPong", [evm.serviceAddress]);
  const address = await app.getAddress();
  const [balance, contractId] = await Promise.all([evm.client.nativeBalance(address), resolveHieroContractId(address)]);
  return { contractId, balance };
}

/** How many transactions this process has submitted: numbers each one's yahcli log. */
let submitted = 0;

/** Who pays for a submitted CLPR transaction. */
export interface SubmitOptions {
  /** An account number, in place of the network's payer. */
  payer?: string;
  /** The treasury, which only a privileged subcommand may use. */
  asTreasury?: boolean;
}

/** The overrides a create-channel can take. */
export interface CreateChannelOverrides {
  verifier?: string;
}

/** The overrides a create-connector can take. */
export interface CreateConnectorOverrides {
  /** The locked stake, in tinybars. */
  stake?: string;
  /** The admin-key flags, in place of the payer's key. */
  adminKey?: string[];
}

/** CLPR transactions on one Hiero network, paid by its user payer unless told otherwise. */
export class HieroClprSession {
  readonly network: string;
  /** The payer's account number, as yahcli's `-p` takes it. */
  readonly payer: string;
  /** The payer's account id, `shard.realm.num`. */
  readonly payerAccount: string;
  /** The payer's key: the admin key of the connectors the cases create, so the payer signs as their admin. */
  readonly admin: OperatorKey;
  readonly dialect: CreateChannelDialect;
  private readonly manifestProofArgs: string[];

  constructor(private readonly hapi: HapiFacet) {
    const def = getNetworkDef(hapi.client.network);
    if (!def.hapi) throw new Error(`[clpr] ${def.id} has no HAPI connection in the network catalog`);
    const payer = resolvePayer(def.hapi);
    if (payer.key.kind !== "ecdsa") throw new Error(`[clpr] ${def.id}: its payer has no ECDSA key to administer connectors with`);
    this.network = def.id;
    this.payerAccount = payer.accountId;
    this.payer = String(parseAccountId(payer.accountId).num);
    this.admin = new OperatorKey(payer.key.hex);
    this.dialect = createChannelDialect();
    this.manifestProofArgs = clprSupportsEndpointManifest() ? ["--endpoint-manifest-proof-hex", "0x"] : [];
  }

  /** An account id of this network from its number. */
  account(num: string): string {
    const { shard, realm } = parseAccountId(this.payerAccount);
    return formatAccountId({ shard, realm, num: BigInt(num) });
  }

  /** Submit `yahcli clpr <subcommand> <args>` and return how it ended: paid by the network's payer unless `opts` says otherwise. */
  submit(subcommand: string, args: string[], opts: SubmitOptions = {}): Promise<HieroClprOutcome> {
    const payer = opts.asTreasury ? ADMIN_PAYER : (opts.payer ?? this.payer);
    const label = `${this.network}-clpr-failure-${++submitted}-${subcommand}`;
    return hieroClprTxn(label, subcommand, args, { payer, network: this.hapi.client.hapi.yahcliNetwork });
  }

  /** create-channel arguments for channel `id`, checked by `verifier`, with a random salt and peer verifier and a one-byte config proof. */
  createChannelArgs(id: string, verifier: string, overrides: CreateChannelOverrides = {}): string[] {
    return [
      this.dialect.channelIdFlag, id,
      "--salt", ethers.hexlify(ethers.randomBytes(32)),
      "--peer-verifier", ethers.hexlify(ethers.randomBytes(20)),
      "--verifier-contract", overrides.verifier ?? verifier,
      "--config-proof-hex", "0x00",
      ...this.manifestProofArgs,
    ];
  }

  /**
   * create-connector arguments for connector `c` on `channelId`, backed by `contract`, administered by
   * the payer's key. yahcli signs the transaction with `c`'s key, which create-connector requires.
   */
  createConnectorArgs(channelId: string, c: ConnectorIdentity, contract: string, overrides: CreateConnectorOverrides = {}): string[] {
    return [
      "--identity", writeConnectorIdentity(c.key.wallet.privateKey, c.salt),
      "--channel-id", channelId,
      "--connector-contract", contract,
      "--locked-stake", overrides.stake ?? HIERO_MIN_STAKE_TINYBARS,
      ...(overrides.adminKey ?? ["--admin-key", this.admin.pubKey64]),
    ];
  }

  /** delete-connector arguments for connector `connectorId` on `channelId`, paying its stake to `recipient`. */
  deleteConnectorArgs(channelId: string, connectorId: string, recipient: string = this.payerAccount): string[] {
    return ["--channel-id", channelId, "--connector-id", connectorId, "--stake-recipient", recipient];
  }

  /**
   * A new user account with a key of its own, funded with 10 hbar by the payer: its account number.
   * yahcli stages every new key under the same file name, so creations are serialized across processes.
   */
  async createUserAccount(memo: string): Promise<string> {
    return withProcessLock(path.join(yahcliDir(), ".user-account.lock"), async () => {
      const created = await this.hapi.client.yahcli(
        `${this.network}-clpr-failure-create-account`,
        ["accounts", "create", "--keyType", "SECP256K1", "--amount", "10", "--denomination", "hbar", "--memo", memo],
        { payer: this.payer },
      );
      const accountNum = /SUCCESS - account num=(\d+)/.exec(created.combined)?.[1];
      if (!accountNum) throw new Error(`[clpr] no new account in yahcli output (${created.logPath})`);
      return accountNum;
    });
  }

  /** Run `fn` with the admin-key flags of an empty key list, which no signature satisfies. */
  async withEmptyAdminKey<T>(fn: (adminKey: string[]) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clpr-admin-key-"));
    const keyFile = path.join(dir, "empty-key-list.bin");
    fs.writeFileSync(keyFile, EMPTY_KEY_LIST);
    try {
      return await fn(["--admin-key-file", keyFile]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
