/**
 * Generates Besu QBFT genesis configuration files for a 4-node validator network.
 *
 * Outputs:
 *   genesis/besu/genesis.json        - QBFT genesis file
 *   genesis/besu/static-nodes.json   - enode URLs for each validator
 *   genesis/besu/keys/validator{0-3}.key - private key files
 */

import { encodeRlp, Wallet } from "ethers";
import { writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { initScriptLogging } from "#shared/log-router.js";
import { VALIDATOR_CONTRACT_ADDRESS, validatorContractCode, validatorContractStorage } from "#shared/qbft-validator-contract.js";

initScriptLogging("networks", "generate-besu-genesis");

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// chainId is parameterizable so the dual-EVM suite can generate a second,
// independent Besu network (besu2) with a distinct chain id. Defaults to the
// canonical besu1 value used by the Besu<->Hiero flow.
const CHAIN_ID = parseInt(process.env.BESU_CHAIN_ID ?? "31337", 10);
const BLOCK_PERIOD_SECONDS = 1;
const EPOCH_LENGTH = 30000;
const REQUEST_TIMEOUT_SECONDS = 4;
const GAS_LIMIT = "0x1C9C380"; // 30,000,000

// 1,000,000 ETH in wei expressed as a hex string
// 1_000_000 * 10^18 = 1e24 = 0xD3C21BCECCEDA1000000
const ONE_MILLION_ETH_WEI = "0xD3C21BCECCEDA1000000";

const RELEASE_NAME = process.env.BESU_RELEASE_NAME ?? "besu";
const NAMESPACE = process.env.BESU_NAMESPACE ?? "default";

// Number of QBFT validators to materialize: the create script's --validators. The
// default networks run one. The four-validator networks (besu3) need
// verifiers that check a quorum of seals and follow a rotating set.
const VALIDATOR_COUNT = parseInt(process.env.BESU_VALIDATOR_COUNT ?? "1", 10);
if (!(VALIDATOR_COUNT >= 1 && VALIDATOR_COUNT <= 4)) {
  throw new Error(`BESU_VALIDATOR_COUNT must be 1 to 4 (one per deterministic key), got ${process.env.BESU_VALIDATOR_COUNT}`);
}

// Where the validator set lives: "header" lists it in extraData and validators vote it in and out;
// "contract" keeps it in the validator contract's storage (shared/lib/qbft-validator-contract.ts), which
// Besu reads every block and its admin (validator0) rewrites. The create script's --validator-selection.
const VALIDATOR_SELECTION = process.env.BESU_VALIDATOR_SELECTION ?? "header";
if (VALIDATOR_SELECTION !== "header" && VALIDATOR_SELECTION !== "contract") {
  throw new Error(`BESU_VALIDATOR_SELECTION must be header or contract, got ${VALIDATOR_SELECTION}`);
}

// Deterministic test-only validator private keys
const VALIDATOR_PRIVATE_KEYS = [
  "0x8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63",
  "0xc87509a1c067bbde78beb793e6fa76530b6382a4c0241e5e4a9ec0a0f44dc0d3",
  "0xae6ae8e5ccbfb04590405997ee2d52d2b330726137b875053c36d94e974d162f",
  "0xdbbad3b535d9e1ccb5bf2d0b8e89e03f55e5d6a236d41e2e91cfb3a7c5b21fa0",
].slice(0, VALIDATOR_COUNT);

// Deployer / pre-funded accounts
const DEPLOYER_PRIVATE_KEYS = [
  "0x4c0883a69102937d6231471b5dbb6204fe512961708279f21a4b6f0aac5e3e5e",
  "0x6370fd033278c143179d81c5526140625662b8daa446c22ee2d73db3707e620c",
];

// ---------------------------------------------------------------------------
// Derive wallets
// ---------------------------------------------------------------------------

const validatorWallets = VALIDATOR_PRIVATE_KEYS.map((pk) => new Wallet(pk));
const deployerWallets = DEPLOYER_PRIVATE_KEYS.map((pk) => new Wallet(pk));

console.log("Validator addresses:");
validatorWallets.forEach((w, i) => {
  console.log(`  validator${i}: ${w.address}`);
});
console.log("Deployer addresses:");
deployerWallets.forEach((w, i) => {
  console.log(`  deployer${i}: ${w.address}`);
});

// ---------------------------------------------------------------------------
// Build alloc
// ---------------------------------------------------------------------------

const alloc: Record<string, { balance: string; code?: string; storage?: Record<string, string> }> = {};
for (const w of [...validatorWallets, ...deployerWallets]) {
  // alloc keys are lowercase addresses without 0x prefix in Besu genesis
  alloc[w.address.toLowerCase()] = { balance: ONE_MILLION_ETH_WEI };
}
if (VALIDATOR_SELECTION === "contract") {
  alloc[VALIDATOR_CONTRACT_ADDRESS.slice(2)] = {
    balance: "0x0",
    code: validatorContractCode(),
    storage: validatorContractStorage(validatorWallets.map((w) => w.address), validatorWallets[0].address),
  };
}

// ---------------------------------------------------------------------------
// Build QBFT extraData
// ---------------------------------------------------------------------------

// Addresses must be sorted lexicographically (lowercase, without 0x prefix)
const sortedAddresses = validatorWallets
  .map((w) => w.address.toLowerCase())
  .sort();

// QBFT extraData: RLP([vanity, validators, vote, round, committedSeals]).
// Vanity is INSIDE the outer list (unlike IBFT2, which prepends raw vanity bytes).
const vanity = "0x" + "00".repeat(32);
// In contract mode the set is in the validator contract, and extraData lists none (Besu's QBFT docs).
const extraData = encodeRlp([
  vanity,
  VALIDATOR_SELECTION === "contract" ? [] : sortedAddresses,
  [],
  "0x",
  [],
]);

// ---------------------------------------------------------------------------
// Build genesis.json
// ---------------------------------------------------------------------------

// Activate every fork through PRAGUE at genesis. clpr-smart-contracts compiles
// with evm_version = "osaka", but its required opcodes/precompiles (PUSH0,
// MCOPY/TSTORE, EIP-2537 BLS) are all present from Prague; without these,
// contract initcode hits invalid opcodes and OOG-reverts.
// Osaka is intentionally left INACTIVE (osakaTime far-future, below): Osaka's
// EIP-7825 caps every transaction/eth_call at 16,777,216 gas, but a same-ledger
// swap delivers a 2-message inbound CLPR bundle whose pure-Solidity SHA-384
// Hiero-verifier costs ~17M gas — it can NEVER fit under the Osaka cap (OOG
// surfaces as `execution reverted data="0x"`, and the relay retries the Release
// forever). Prague (no per-tx cap) lets the bundle use the 30M block gas limit.
// Mirrors clpr-smart-contracts/test/e2e/backend/genesis-{a,b}.json.
const genesis = {
  config: {
    chainId: CHAIN_ID,
    homesteadBlock: 0,
    eip150Block: 0,
    eip155Block: 0,
    eip158Block: 0,
    byzantiumBlock: 0,
    constantinopleBlock: 0,
    petersburgBlock: 0,
    istanbulBlock: 0,
    muirGlacierBlock: 0,
    berlinBlock: 0,
    londonBlock: 0,
    shanghaiTime: 0,
    cancunTime: 0,
    pragueTime: 0,
    osakaTime: 4102444800, // 2100-01-01 — Osaka disabled (EIP-7825 16.7M tx gas cap; see note above)
    qbft: {
      blockperiodseconds: BLOCK_PERIOD_SECONDS,
      epochlength: EPOCH_LENGTH,
      requesttimeoutseconds: REQUEST_TIMEOUT_SECONDS,
      ...(VALIDATOR_SELECTION === "contract" ? { validatorcontractaddress: VALIDATOR_CONTRACT_ADDRESS } : {}),
    },
  },
  nonce: "0x0",
  timestamp: "0x0",
  gasLimit: GAS_LIMIT,
  difficulty: "0x1",
  mixHash:
    "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365",
  coinbase: "0x0000000000000000000000000000000000000000",
  alloc,
  extraData,
};

// ---------------------------------------------------------------------------
// Build static-nodes.json
// ---------------------------------------------------------------------------

// The uncompressed public key (without 04 prefix) is used as the enode ID.
// ethers Wallet exposes signingKey.publicKey as "04<64-bytes-hex>".
const staticNodes = validatorWallets.map((w, i) => {
  const pubKeyFull = w.signingKey.publicKey; // "0x04<128 hex chars>"
  const enodeId = pubKeyFull.slice(4); // strip "0x04"
  const host = `${RELEASE_NAME}-${i}.${RELEASE_NAME}-headless.${NAMESPACE}.svc.cluster.local`;
  return `enode://${enodeId}@${host}:30303`;
});

// ---------------------------------------------------------------------------
// Write files
// ---------------------------------------------------------------------------

// Output dir is parameterizable so besu2's genesis/static-nodes/keys land in a
// separate tree (e.g. genesis/besu2) instead of overwriting besu1's.
const outDir = process.env.BESU_GENESIS_OUT_DIR
  ? (process.env.BESU_GENESIS_OUT_DIR.startsWith("/")
      ? process.env.BESU_GENESIS_OUT_DIR
      : join(__dirname, "..", "..", "..", process.env.BESU_GENESIS_OUT_DIR))
  : __dirname;
const keysDir = join(outDir, "keys");
mkdirSync(keysDir, { recursive: true });

const genesisPath = join(outDir, "genesis.json");
writeFileSync(genesisPath, JSON.stringify(genesis, null, 2) + "\n");
console.log(`\nWrote: ${genesisPath}`);

const staticNodesPath = join(outDir, "static-nodes.json");
writeFileSync(staticNodesPath, JSON.stringify(staticNodes, null, 2) + "\n");
console.log(`Wrote: ${staticNodesPath}`);

validatorWallets.forEach((w, i) => {
  const keyPath = join(keysDir, `validator${i}.key`);
  // Write just the hex private key (with 0x prefix)
  writeFileSync(keyPath, w.privateKey + "\n");
  console.log(`Wrote: ${keyPath}`);
});

console.log("\nDone.");
