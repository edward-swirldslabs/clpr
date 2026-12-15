/**
 * Hiero facts the chain layer's Hiero clients share: EVM units and gas limits, and the native ID and
 * endpoint formats. Pure values and functions with no imports, so any process can use them.
 */

/**
 * Hiero's relay takes and reports value in weibars (18 decimals); the EVM behind it sees tinybars
 * (8 decimals), so `msg.value` is the JSON-RPC value divided by this.
 */
export const WEIBAR_PER_TINYBAR = 10n ** 10n;

/** Decimals of the native unit inside Hiero's EVM: tinybars. */
export const HIERO_EVM_NATIVE_DECIMALS = 8;

export const TINYBAR_PER_HBAR = 10n ** 8n;

/**
 * Gas limits for writes over Hiero's JSON-RPC relay, by the family of contract they target.
 *
 * Hiero's writes go out at a fixed limit, never at an estimate:
 *   - `eth_estimateGas` reports `CONTRACT_REVERT_EXECUTED` with empty revert data for a call that
 *     reaches a system contract (a CLPR send through `ClprService.sendMessage`, say). ethers reports
 *     it as `execution reverted (no data present; likely require(false) occurred)`, which reads like a
 *     failed contract guard; the same call succeeds at an explicit limit.
 *   - Estimating a value transfer to an address with no account yet (it creates a hollow account)
 *     fails in the mirror node's simulation.
 *   - Estimating some contract creations fails with `INSUFFICIENT_GAS`.
 *
 * Hedera reserves `gasLimit × gasPrice` up front, per call, so each limit covers the costliest write
 * of its family and no more, and a higher limit needs a better-funded sender.
 */
export const HIERO_GAS_LIMITS = {
  /** A native value transfer, including one that creates the recipient's account. */
  transfer: 1_000_000,
  /** A plain contract write. */
  routerCall: 1_000_000,
  /** A CLPR test-application write. */
  appCall: 1_500_000,
  /** A heavy write: an ERC-20 transfer and a CLPR send in one call. */
  settlementCall: 4_000_000,
  /** An ERC-20 token deployment. */
  tokenDeploy: 3_000_000,
  /** A CLPR test-application deployment. */
  appDeploy: 4_000_000,
} as const;

export type GasFamily = keyof typeof HIERO_GAS_LIMITS;

export interface AccountIdParts {
  shard: bigint;
  realm: bigint;
  num: bigint;
}

const ACCOUNT_ID = /^(?:(\d+)\.(\d+)\.)?(\d+)$/;

/**
 * An account id, `shard.realm.num` or a bare `num`, on the network whose shard and realm are given.
 * A bare number is that network's account; a qualified id from another shard or realm is refused.
 */
export function qualifyAccountId(id: string, network: { shard: bigint; realm: bigint }): AccountIdParts {
  const match = ACCOUNT_ID.exec(id.trim());
  if (!match) throw new Error(`not an account id: "${id}"`);
  const num = BigInt(match[3]);
  if (match[1] === undefined) return { shard: network.shard, realm: network.realm, num };
  const parts = { shard: BigInt(match[1]), realm: BigInt(match[2]), num };
  if (parts.shard !== network.shard || parts.realm !== network.realm) {
    throw new Error(`account ${id} is not on shard ${network.shard}, realm ${network.realm}`);
  }
  return parts;
}

/** A fully qualified account id, `shard.realm.num`. */
export function parseAccountId(id: string): AccountIdParts {
  const match = ACCOUNT_ID.exec(id.trim());
  if (!match || match[1] === undefined) throw new Error(`not a shard.realm.num account id: "${id}"`);
  return { shard: BigInt(match[1]), realm: BigInt(match[2]), num: BigInt(match[3]) };
}

export function formatAccountId({ shard, realm, num }: AccountIdParts): string {
  return `${shard}.${realm}.${num}`;
}

/**
 * The long-zero EVM address of entity `shard.realm.num`: shard (4 bytes), realm (8) and num (8),
 * big-endian. 0.0.366, Hiero's CLPR service, is 0x…016e.
 */
export function longZeroAddress(id: string): string {
  const { shard, realm, num } = parseAccountId(id);
  return `0x${shard.toString(16).padStart(8, "0")}${realm.toString(16).padStart(16, "0")}${num.toString(16).padStart(16, "0")}`;
}

/**
 * The contract id a long-zero address names on shard 0, realm 0 (`0x` + 24 zeros + the 16-hex-digit entity number), or
 * undefined for any other address. A contract created over HAPI has no EVM alias, so its address is that form, and its
 * id needs no Mirror Node lookup.
 */
export function longZeroContractId(address: string): string | undefined {
  const match = /^0x0{24}([0-9a-fA-F]{16})$/.exec(address.trim());
  if (!match) return undefined;
  const num = BigInt(`0x${match[1]}`);
  return num === 0n ? undefined : formatAccountId({ shard: 0n, realm: 0n, num });
}

/** A HAPI endpoint, `host:port`, from an env value that may be a bare port (on 127.0.0.1); the fallback when unset. */
export function parseHapiEndpoint(value: string | undefined, fallback: string): string {
  const v = value?.trim();
  if (!v) return fallback;
  if (/^\d+$/.test(v)) return `127.0.0.1:${v}`;
  if (!/^[^:\s/]+:\d+$/.test(v)) throw new Error(`not a host:port HAPI endpoint: "${value}"`);
  return v;
}
