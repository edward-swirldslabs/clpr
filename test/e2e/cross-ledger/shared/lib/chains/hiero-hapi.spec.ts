import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getNetworkDef } from "#catalog/networks.js";
import { HieroEvmClient } from "./hiero-evm.js";
import { HieroHapiClient, resolvePayer, TRACK_ACCOUNT_TINYBARS, type HapiLedger } from "./hiero-hapi.js";

const BASE_KEY = `0x${"42".repeat(32)}`;

/** A ledger in memory: accounts by alias, numbered from 1001, and receipts by transaction id. */
class FakeLedger implements HapiLedger {
  accounts = new Map<string, { id: string; tinybars: bigint }>();
  created: { privateKey: string; tinybars: bigint }[] = [];
  receipts = new Map<string, string>();
  /** Make the next create fail because another process created the account first. */
  loseNextRace = false;
  /** Make the next create fail with no account created. */
  failNextCreate = false;
  closed = false;
  private next = 1001;

  constructor(private readonly prefix: string) {}

  async findByAlias(address: string): Promise<string | undefined> {
    return this.accounts.get(address.toLowerCase())?.id;
  }

  async createWithAlias(privateKey: string, tinybars: bigint): Promise<string> {
    const address = ethers.computeAddress(privateKey);
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("INSUFFICIENT_PAYER_BALANCE");
    }
    if (this.loseNextRace) {
      this.loseNextRace = false;
      this.accounts.set(address.toLowerCase(), { id: `${this.prefix}${this.next++}`, tinybars });
      throw new Error("ALIAS_ALREADY_ASSIGNED");
    }
    this.created.push({ privateKey, tinybars });
    const id = `${this.prefix}${this.next++}`;
    this.accounts.set(address.toLowerCase(), { id, tinybars });
    return id;
  }

  async receiptStatus(transactionId: string): Promise<{ status: string; raw: unknown }> {
    const status = this.receipts.get(transactionId) ?? "UNKNOWN";
    return { status, raw: { status } };
  }

  close(): void {
    this.closed = true;
  }
}

const ENV_KEYS = ["DEPLOYER_PRIVATE_KEY", "E2E_TX_SENDER_ID"] as const;

describe("HieroHapiClient", () => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  let ledger: FakeLedger;
  const hiero1 = () => new HieroHapiClient(getNetworkDef("hiero1"), ledger);

  beforeEach(() => {
    ledger = new FakeLedger("0.0.");
    process.env.DEPLOYER_PRIVATE_KEY = BASE_KEY;
    process.env.E2E_TX_SENDER_ID = "track-a";
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("is the same track identity as the network's EVM client, with its account id", async () => {
    const evm = await new HieroEvmClient(getNetworkDef("hiero1")).trackIdentity();
    const hapi = await hiero1().trackIdentity();

    expect(hapi.address).toBe(evm.address);
    expect(hapi.privateKey).toBe(evm.privateKey);
    expect(hapi.accountId).toBe("0.0.1001");
  });

  it("finds the track's account when it exists, and creates it funded for the track's fees when not", async () => {
    const client = hiero1();
    const first = await client.trackIdentity();
    const again = await client.trackIdentity();

    expect(again.accountId).toBe(first.accountId);
    expect(ledger.created).toEqual([{ privateKey: first.privateKey, tinybars: TRACK_ACCOUNT_TINYBARS }]);
  });

  it("creates a fresh identity with nothing in it, the same as the EVM client's for the same seed", async () => {
    const evm = await new HieroEvmClient(getNetworkDef("hiero1")).newIdentity("R1");
    const hapi = await hiero1().newIdentity("R1");

    expect(hapi.address).toBe(evm.address);
    expect(ledger.created).toEqual([{ privateKey: evm.privateKey, tinybars: 0n }]);
  });

  it("takes the account another process created first", async () => {
    ledger.loseNextRace = true;
    const identity = await hiero1().newIdentity("R1");

    expect(identity.accountId).toBe("0.0.1001");
  });

  it("reports a failed create when no account turns up", async () => {
    ledger.failNextCreate = true;
    await expect(hiero1().newIdentity("R1")).rejects.toThrow(/INSUFFICIENT_PAYER_BALANCE/);
  });

  it("reports a transaction's receipt status, ok only on SUCCESS", async () => {
    ledger.receipts.set("0.0.1001@1.1", "SUCCESS");
    ledger.receipts.set("0.0.1001@1.2", "INVALID_SIGNATURE");
    const client = hiero1();

    expect(await client.waitFinal({ transactionId: "0.0.1001@1.1" })).toMatchObject({ network: "hiero1", ok: true, status: "SUCCESS" });
    expect(await client.waitFinal({ transactionId: "0.0.1001@1.2" })).toMatchObject({ ok: false, status: "INVALID_SIGNATURE" });
  });

  it("closes its ledger connection", () => {
    hiero1().close();
    expect(ledger.closed).toBe(true);
  });

  it("refuses a network with no native API", () => {
    expect(() => new HieroHapiClient(getNetworkDef("besu1"), ledger)).toThrow(/no HAPI connection/);
  });
});

describe("resolvePayer", () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "chains-hapi-"));
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("pays as the account and ECDSA key the env names, on the network's shard and realm", () => {
    const conn = getNetworkDef("hiero1").hapi!;

    expect(resolvePayer(conn, { HIERO_DEPLOYER_ACCOUNT_ID: "1002", DEPLOYER_PRIVATE_KEY: BASE_KEY })).toEqual({
      accountId: "0.0.1002",
      key: { kind: "ecdsa", hex: "42".repeat(32) },
    });
    expect(resolvePayer(conn, { HIERO_DEPLOYER_ACCOUNT_ID: "0.0.1002", DEPLOYER_PRIVATE_KEY: BASE_KEY }).accountId).toBe("0.0.1002");
  });

  it("names the env var it is missing", () => {
    const conn = getNetworkDef("hiero1").hapi!;
    expect(() => resolvePayer(conn, { DEPLOYER_PRIVATE_KEY: BASE_KEY })).toThrow(/HIERO_DEPLOYER_ACCOUNT_ID not set/);
  });

  it("pays as a network's genesis treasury, with the key its node repo ships", () => {
    const keyDir = path.join(repo, "hedera-node", "data", "onboard");
    fs.mkdirSync(keyDir, { recursive: true });
    fs.writeFileSync(path.join(keyDir, "GenesisPrivKey.txt"), "302e0201\n0030 0506\n");

    // A network on shard 11, realm 12 whose payer is its genesis treasury, as a node repo's own network would be.
    const genesis = { ...getNetworkDef("hiero1").hapi!, nodeAccountId: "11.12.3", payer: { genesisKeyRepoEnv: "CLPR_CONSENSUS_NODE_DIR" } };
    expect(resolvePayer(genesis, { CLPR_CONSENSUS_NODE_DIR: repo })).toEqual({
      accountId: "11.12.2",
      key: { kind: "der", hex: "302e020100300506" },
    });
  });
});
