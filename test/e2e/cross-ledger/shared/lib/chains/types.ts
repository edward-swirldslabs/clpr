/**
 * The chain layer: one client per interface a network exposes, and kind of network. Product
 * handles sit on these clients; tests talk to the handles. A client owns identities (the track's
 * sender, fresh recipients), ID formats, units, submitting a transaction and waiting for finality.
 */

/** How the harness reaches a network: the `interface` capability's values. A new kind of network adds one. */
export type ChainKind = "evm" | "hapi" | "ledger-api";

/** An account a test acts as or sends to, held by a key: on an EVM, and on Hiero. */
export interface Identity {
  /** Catalog network id. */
  readonly network: string;
  /** Checksummed EVM address. On Hiero, the account's alias: the same identity over JSON-RPC and HAPI. */
  readonly address: string;
  /** The native account id, `shard.realm.num`, on a network that has one. */
  readonly accountId?: string;
  /** 0x-hex secp256k1 private key. */
  readonly privateKey: string;
}

/** A transaction's final outcome. `ok` is false for a revert or a failed status; waiting never throws for one. */
export interface Receipt<Raw = unknown> {
  readonly network: string;
  readonly ok: boolean;
  /** The chain's own status: `1` / `0` on an EVM, the HAPI response code name over HAPI. */
  readonly status: string;
  readonly raw: Raw;
}

/** `Id` is what an identity is on the client's kind of network: a keyed account by default. */
export interface ChainClient<Tx = unknown, Raw = unknown, Id = Identity> {
  readonly kind: ChainKind;
  /** Catalog network id. */
  readonly network: string;
  /** The identity this process sends as: the track's own sender, or the deployer on a deployer track. */
  trackIdentity(): Promise<Id>;
  /** A fresh identity, the same for the same seed, with any setup it needs before it can receive. */
  newIdentity(seed: string): Promise<Id>;
  /** Wait until `tx` is final and report its outcome. */
  waitFinal(tx: Tx): Promise<Receipt<Raw>>;
}
