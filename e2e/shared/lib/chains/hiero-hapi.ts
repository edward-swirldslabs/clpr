import * as fs from "node:fs";
import * as path from "node:path";
import {
  AccountCreateTransaction,
  AccountId,
  AccountInfoQuery,
  Client,
  Hbar,
  PrivateKey,
  Status,
  StatusError,
  TransactionId,
  TransactionReceiptQuery,
} from "@hiero-ledger/sdk";
import type { HapiConnection, NetworkDef } from "#catalog/networks.js";
import { yahcliAsync, type YahcliOptions, type YahcliResult } from "../yahcli.js";
import { formatAccountId, parseAccountId, parseHapiEndpoint, qualifyAccountId, TINYBAR_PER_HBAR } from "./hiero.js";
import { identityKey, identityOf, trackKey } from "./identities.js";
import type { ChainClient, Identity, Receipt } from "./types.js";

/** What a track account the client creates starts with: its fees for a whole run. */
export const TRACK_ACCOUNT_TINYBARS = 1_000n * TINYBAR_PER_HBAR;

/** The account that pays for the client's account creations, and its key in the SDK's string forms. */
export interface HapiPayerKey {
  accountId: string;
  key: { kind: "ecdsa"; hex: string } | { kind: "der"; hex: string };
}

/** Where a node repo keeps the genesis treasury's key: DER hex. */
const GENESIS_KEY_FILE = path.join("hedera-node", "data", "onboard", "GenesisPrivKey.txt");

function requireEnvValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} not set`);
  return value;
}

/** The payer a network's HAPI config names, read from the environment (and, for a genesis treasury, its node repo). */
export function resolvePayer(conn: HapiConnection, env: NodeJS.ProcessEnv = process.env): HapiPayerKey {
  const { shard, realm } = parseAccountId(conn.nodeAccountId);
  if ("accountIdEnv" in conn.payer) {
    const accountId = formatAccountId(qualifyAccountId(requireEnvValue(env, conn.payer.accountIdEnv), { shard, realm }));
    const hex = requireEnvValue(env, conn.payer.keyEnv).replace(/^0x/, "");
    return { accountId, key: { kind: "ecdsa", hex } };
  }
  const file = path.join(requireEnvValue(env, conn.payer.genesisKeyRepoEnv), GENESIS_KEY_FILE);
  const hex = fs.readFileSync(file, "utf8").replace(/\s+/g, "");
  return { accountId: formatAccountId({ shard, realm, num: 2n }), key: { kind: "der", hex } };
}

/** The ledger operations the client is built on. The SDK implements them; specs fake them. */
export interface HapiLedger {
  /** The id of the account whose alias is `address`, or undefined when there is none. */
  findByAlias(address: string): Promise<string | undefined>;
  /**
   * Create an account keyed and aliased by `privateKey` (ECDSA, 0x-hex), holding `tinybars`, that
   * takes any HTS token without an explicit association. Returns its id.
   */
  createWithAlias(privateKey: string, tinybars: bigint): Promise<string>;
  /** A transaction's receipt status, by its id (`payer@seconds.nanos`). */
  receiptStatus(transactionId: string): Promise<{ status: string; raw: unknown }>;
  close(): void;
}

/** HapiLedger over the Hiero SDK, connected to one node, paying as the network's payer. */
export class SdkLedger implements HapiLedger {
  private client?: Client;

  constructor(private readonly conn: HapiConnection, private readonly env: NodeJS.ProcessEnv = process.env) {}

  private sdk(): Client {
    if (!this.client) {
      const payer = resolvePayer(this.conn, this.env);
      const key = payer.key.kind === "ecdsa" ? PrivateKey.fromStringECDSA(payer.key.hex) : PrivateKey.fromStringDer(payer.key.hex);
      const endpoint = parseHapiEndpoint(this.env[this.conn.endpoint.env], this.conn.endpoint.default);
      this.client = Client.forNetwork({ [endpoint]: AccountId.fromString(this.conn.nodeAccountId) }).setOperator(
        AccountId.fromString(payer.accountId),
        key,
      );
    }
    return this.client;
  }

  async findByAlias(address: string): Promise<string | undefined> {
    const { shard, realm } = parseAccountId(this.conn.nodeAccountId);
    try {
      const info = await new AccountInfoQuery()
        .setAccountId(AccountId.fromEvmAddress(Number(shard), Number(realm), address))
        .execute(this.sdk());
      return info.accountId.toString();
    } catch (err) {
      if (err instanceof StatusError && err.status === Status.InvalidAccountId) return undefined;
      throw err;
    }
  }

  async createWithAlias(privateKey: string, tinybars: bigint): Promise<string> {
    const key = PrivateKey.fromStringECDSA(privateKey.replace(/^0x/, ""));
    const tx = new AccountCreateTransaction()
      .setECDSAKeyWithAlias(key)
      .setMaxAutomaticTokenAssociations(-1)
      .setInitialBalance(Hbar.fromTinybars(tinybars.toString()))
      .freezeWith(this.sdk());
    // An account aliased by a key is created only with that key's signature.
    const response = await (await tx.sign(key)).execute(this.sdk());
    const receipt = await response.getReceipt(this.sdk());
    if (!receipt.accountId) throw new Error(`account create ${response.transactionId} returned no account id`);
    return receipt.accountId.toString();
  }

  async receiptStatus(transactionId: string): Promise<{ status: string; raw: unknown }> {
    const receipt = await new TransactionReceiptQuery()
      .setTransactionId(TransactionId.fromString(transactionId))
      .setValidateStatus(false)
      .execute(this.sdk());
    return { status: receipt.status.toString(), raw: receipt };
  }

  close(): void {
    this.client?.close();
    this.client = undefined;
  }
}

/** A HAPI transaction, by its id (`payer@seconds.nanos`). */
export interface HapiTxRef {
  transactionId: string;
}

/**
 * Hiero's native API: the SDK, and yahcli for the commands it carries. An identity here is an account
 * with its own ECDSA key and that key's EVM alias, so it is the same identity over the network's EVM.
 * Close the client when done with it: the SDK holds gRPC channels open.
 */
export class HieroHapiClient implements ChainClient<HapiTxRef> {
  readonly kind = "hapi" as const;
  readonly network: string;
  readonly hapi: HapiConnection;
  private readonly ledger: HapiLedger;

  constructor(readonly def: NetworkDef, ledger?: HapiLedger) {
    if (!def.hapi) throw new Error(`${def.id} has no HAPI connection in the network catalog`);
    this.network = def.id;
    this.hapi = def.hapi;
    this.ledger = ledger ?? new SdkLedger(def.hapi);
  }

  /** The track's key as an account: found by its alias, else created and funded for the track's fees. */
  trackIdentity(): Promise<Identity> {
    return this.ensureAccount(trackKey(this.def), TRACK_ACCOUNT_TINYBARS);
  }

  /** An account that can receive at once: native value, and any HTS token through automatic association. */
  newIdentity(seed: string): Promise<Identity> {
    return this.ensureAccount(identityKey(this.def, seed), 0n);
  }

  /** The account keyed and aliased by `privateKey`: found, or created holding `tinybars`. */
  async ensureAccount(privateKey: string, tinybars: bigint): Promise<Identity> {
    const identity = identityOf(this.network, privateKey);
    let accountId = await this.ledger.findByAlias(identity.address);
    if (!accountId) {
      try {
        accountId = await this.ledger.createWithAlias(identity.privateKey, tinybars);
      } catch (err) {
        // Another process may have created it first.
        accountId = await this.ledger.findByAlias(identity.address);
        if (!accountId) throw err;
      }
    }
    return identityOf(this.network, identity.privateKey, accountId);
  }

  /** HAPI transactions are final once they reach consensus: their receipt. */
  async waitFinal(tx: HapiTxRef): Promise<Receipt> {
    const { status, raw } = await this.ledger.receiptStatus(tx.transactionId);
    return { network: this.network, ok: status === "SUCCESS", status, raw };
  }

  /** yahcli against this network. */
  yahcli(label: string, args: string[], options: Omit<YahcliOptions, "network"> = {}): Promise<YahcliResult> {
    return yahcliAsync(label, args, { ...options, network: this.hapi.yahcliNetwork });
  }

  close(): void {
    this.ledger.close();
  }
}
