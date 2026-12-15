/**
 * CLPR core's namespaces: proofs, signing sets, the CLPR service a network runs, fees, the edge axes
 * (what builds a proof, what checks it, and whether the checker's anchor follows the signing set), the
 * `clpr/*` roles, IMPLEMENTATIONS, the table that says where each prover and verifier lives in the
 * mono-repo, and ROTATION_FOLLOWED_ON, the table that says which verifiers follow each signing set.
 */

import type { AxisDef, ValueDef } from "../capabilities.js";

export const CLPR_AXES = {
  proof: {
    level: "node",
    owner: "clpr-core",
    description: "The proof a network's state is proven with. Edges carry it, as `prover` and `verifier`.",
    defaultSensitive: false,
    values: {
      qbft: { description: "Besu QBFT: validator seals over a block header." },
      hiero: { description: "A Hiero state proof, signed with the network's TSS key." },
      ethereum: {
        description:
          "Ethereum proof of stake: a beacon sync-committee signature over a header whose state records a finalized " +
          "block, with SSZ branches down to that block's execution state and Merkle-Patricia proofs of the service's storage.",
      },
    },
  },
  signers: {
    level: "node",
    owner: "clpr-core",
    description:
      "Whether a test can change the set that signs a network's proofs, and how. The rotation cases require " +
      "`signers:rotatable` on their source, whatever the chain, and `rotation:followed` on the leg whose destination's " +
      "anchor they check; the part after `rotatable/` names the mechanism behind the rotation handle " +
      "(clpr/test/helpers/signer-rotation.ts).",
    defaultSensitive: false,
    values: {
      "rotatable/qbft-vote": {
        description:
          "Several QBFT validators that list the set in every header; a test votes one in or out " +
          "(qbft_proposeValidatorVote from each current validator).",
      },
      "rotatable/qbft-contract": {
        description:
          "Several QBFT validators whose set a validator contract's address[] holds (contract mode); a test rewrites " +
          "the array (setValidators from the contract's admin).",
      },
    },
  },
  "clpr-service": {
    level: "node",
    owner: "clpr-core",
    description: "The CLPR service implementation on a network: the contract or native service messages go through.",
    defaultSensitive: true,
    values: {
      solidity: { description: "The Solidity ClprService from smart-contracts/." },
      "native/hcn": {
        description:
          "Hiero's native CLPR service, hiero-consensus-node's hedera-clpr-service-impl. " +
          "It has no EVM address.",
      },
    },
  },
  fee: {
    level: "node",
    owner: "clpr-core",
    description: "What a network's gas, value and CLPR fees are paid in. A case that pays or asserts native value requires fee:native.",
    defaultSensitive: false,
    values: {
      native: { description: "Gas and value in the chain's native coin." },
      token: { description: "No native value; fees in a token." },
    },
  },
  prover: {
    level: "edge",
    owner: "clpr-core",
    description:
      "What builds A's proof on the edge A→B, by A's proof: the relay's bundle constructor when A is an EVM chain, " +
      "the node's own CLPR service when A is Hiero.",
    defaultSensitive: true,
    values: {
      qbft: { description: "The relay's QBFT bundle constructor (endpoint/)." },
      hiero: { description: "The Hiero node's CLPR service building a state proof (hiero-consensus-node)." },
      ethereum: { description: "The relay's Ethereum proof-of-stake bundle constructor, from beacon light-client updates (endpoint/)." },
    },
  },
  verifier: {
    level: "edge",
    owner: "clpr-core",
    description:
      "What B runs to check A's proof on the edge A→B: `<proof>@<host>`, where the host is the implementation B's " +
      "CLPR service runs it in (solidity or hcn).",
    defaultSensitive: true,
    values: {
      "qbft@solidity": { description: "QbftHeaderModeVerifier, a Solidity contract on an EVM endpoint." },
      "hiero@solidity": { description: "HieroVerifier (TSS and WRAPS), a Solidity contract on an EVM endpoint." },
      "ethereum@solidity": { description: "EthMainnetVerifier, a Solidity contract on an EVM endpoint." },
      "qbft@hcn": { description: "Hiero's BesuQBFT verifier system contract." },
      "hiero@hcn": { description: "Hiero's CLPR system contract verifying another Hiero network's state proof." },
      "ethereum@hcn": { description: "Hiero's Ethereum verifier system contract." },
    },
  },
  rotation: {
    level: "edge",
    owner: "clpr-core",
    description:
      "Whether, on the edge A→B, B's trust anchor for A follows the set that signs A's proofs. Derived from A's `signers` " +
      "and the edge's verifier (ROTATION_FOLLOWED_ON): a rotation case requires it on the leg whose anchor it checks.",
    defaultSensitive: false,
    values: {
      followed: { description: "B's anchor for A follows A's signing set as A's rotation handle changes it." },
    },
  },
} as const satisfies Record<string, AxisDef>;

export const CLPR_ROLES = {
  "clpr/endpoint": { description: "A direct CLPR endpoint: a ledger CLPR scenarios connect straight to another endpoint." },
} as const satisfies Record<string, ValueDef>;

/** Where one implementation lives: a repo (this mono-repo, or an external sibling), and globs relative to its root. */
export interface Implementation {
  repo: string;
  paths: readonly string[];
}

type ProverValue = keyof typeof CLPR_AXES.prover.values;
type VerifierValue = keyof typeof CLPR_AXES.verifier.values;
type SignersValue = keyof typeof CLPR_AXES.signers.values;

/**
 * For each `signers` value, the verifiers whose trust anchor for a source with it follows its signing set as the
 * source's rotation handle changes it. On the edge A→B, edge derivation provides `rotation:followed` when A's
 * `signers` value lists the edge's verifier here. Every `signers` value has a row, empty where no verifier follows.
 */
export const ROTATION_FOLLOWED_ON: Record<SignersValue, readonly VerifierValue[]> = {
  "rotatable/qbft-vote": ["qbft@solidity", "qbft@hcn"],
  "rotatable/qbft-contract": ["qbft@solidity", "qbft@hcn"],
};

const CLPR_IMPL = "hedera-node/hedera-clpr-service-impl/**";
const SYSTEM_CONTRACTS = "hedera-node/hedera-smart-contract-service-impl/**/systemcontracts";
const BLOCKS = "hedera-node/hapi-utils/**/hapi/utils/blocks";
// The relay has one module per network; the EVM provers (QBFT, Ethereum) share clpr-relay-evm-common.
const RELAY_EVM_COMMON = "ledgers/evm/endpoint/**";

// Code every verifier of one implementation shares for an EVM chain's proof (QBFT and Ethereum both prove
// EVM state): each of those verifiers lists it.
const SOLIDITY_EVM = ["smart-contracts/src/verifiers/evm/common/**", "smart-contracts/src/libraries/proof/evm/**"];
const HCN_EVM = [`${CLPR_IMPL}/verifier/{evm/**,EvmClprVerifier.java,Secp256k1Recovery.java,Rlp.java}`];

/**
 * Every prover and verifier, and where it lives: `clpr` (this mono-repo, paths from its root) or the
 * external hiero-consensus-node. It drives edge derivation (an edge whose prover or verifier has no entry
 * can't be wired) and seeds the impact rules (a change under these paths affects that value). Code every
 * verifier of one implementation shares is listed under each of them, and so are the test verifiers the
 * harness deploys in their place (smart-contracts/test/*E2EVerifier.sol). Code every edge uses
 * (E2EApplication, the ClprService) is left to the impact rules.
 *
 * A Hiero node verifies through system contracts in its smart-contract service, so the @hcn entries point there.
 */
export const IMPLEMENTATIONS: {
  prover: Record<ProverValue, readonly Implementation[]>;
  verifier: Record<VerifierValue, readonly Implementation[]>;
} = {
  prover: {
    qbft: [{ repo: "clpr", paths: ["ledgers/besu/endpoint/**", "ledgers/besu/bundle/**", RELAY_EVM_COMMON] }],
    ethereum: [{ repo: "clpr", paths: ["ledgers/ethereum/endpoint/**", "ledgers/ethereum/bundle/**", RELAY_EVM_COMMON] }],
    hiero: [
      {
        repo: "hiero-consensus-node",
        paths: [
          `${CLPR_IMPL}/impl/ClprStateProofManager.java`,
          "hedera-node/hedera-app/**/workflows/clpr/{ClprBundleProducer,ClprHieroProofCodec,ClprHieroProofSelfCheck,ClprHieroProvenancePlanner}.java",
          // The TSS, hinTS and history signing that signs the proof.
          "hedera-node/hedera-app/**/node/app/{tss,hints,history}/**",
          `${BLOCKS}/{MerklePathBuilder,StateProofBuilder,HashUtils}.java`,
        ],
      },
    ],
  },
  verifier: {
    "qbft@solidity": [
      {
        repo: "clpr",
        paths: [
          "smart-contracts/src/verifiers/evm/qbft/**",
          "smart-contracts/src/libraries/proof/qbft/**",
          ...SOLIDITY_EVM,
          "smart-contracts/test/QbftE2EVerifier.sol",
        ],
      },
    ],
    "hiero@solidity": [
      { repo: "clpr", paths: ["smart-contracts/src/verifiers/hiero/**", "smart-contracts/src/libraries/proof/hiero/**"] },
    ],
    "ethereum@solidity": [
      {
        repo: "clpr",
        paths: [
          "smart-contracts/src/verifiers/evm/ethereum/**",
          "smart-contracts/src/libraries/proof/beacon/**",
          ...SOLIDITY_EVM,
          "smart-contracts/test/EthE2EVerifier.sol",
        ],
      },
    ],
    "qbft@hcn": [
      {
        repo: "hiero-consensus-node",
        paths: [
          `${CLPR_IMPL}/verifier/BesuQbftVerifier.java`,
          `${SYSTEM_CONTRACTS}/besuqbft/**`,
          `${SYSTEM_CONTRACTS}/BesuQBFTVerifierSystemContract.java`,
          ...HCN_EVM,
        ],
      },
    ],
    "hiero@hcn": [
      {
        repo: "hiero-consensus-node",
        paths: [`${SYSTEM_CONTRACTS}/clpr/verify/**`, `${BLOCKS}/{StateProofVerifier,TssVerifier,NativeTssVerifier}.java`],
      },
    ],
    "ethereum@hcn": [
      {
        repo: "hiero-consensus-node",
        paths: [
          `${CLPR_IMPL}/verifier/ethereum/**`,
          `${SYSTEM_CONTRACTS}/ethereum/**`,
          `${SYSTEM_CONTRACTS}/EthereumVerifierSystemContract.java`,
          ...HCN_EVM,
        ],
      },
    ],
  },
};
