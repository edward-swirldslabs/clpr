/**
 * deploy-clpr-core.ts (clpr/lib, imported via #clpr/deploy-clpr-core.js)
 *
 * CLPR contract deploys, delegated to the clpr-smart-contracts deploy CLI: a
 * network's core (ClprService + logic modules, `all` mode) and the Hiero
 * verifier stack (`hiero-verifier` mode). Also the on-chain liveness check
 * (assertClprCoreLive) that the deploy, init and connections stages run before
 * they rely on a core.
 */

import { spawnSync } from "node:child_process";
import * as os from "node:os";
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

const DEPLOY_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export interface DeployClprCoreOpts {
  /** clpr-smart-contracts checkout root (holds the deploy CLI). */
  repoRoot: string;
  /** EVM JSON-RPC URL of the target network (also the CLI's BESU_RPC alias). */
  rpcUrl: string;
  privateKey: string;
  /** Contract owner — must be the deployer so later owner-only config calls pass. */
  owner: string;
  /**
   * CLPR chain identity stored on ClprService: `eip155:<id>` for EVM chains.
   */
  caip: string;
  /** Human label for logs/errors (e.g. "besu2"). */
  label: string;
  /** Extra env for the deploy CLI (e.g. economic-config overrides). */
  extraEnv?: Record<string, string>;
}

export type ClprDeployMode = "all" | "hiero-verifier";

/** Run one supported clpr-smart-contracts deployment mode and parse its JSON output. */
export function deployClprContracts(
  opts: DeployClprCoreOpts,
  mode: ClprDeployMode,
): Record<string, string> {
  const pk = opts.privateKey.startsWith("0x") ? opts.privateKey : `0x${opts.privateKey}`;
  const cliEnvFile = path.join(os.tmpdir(), `clpr-e2e-${opts.label}-deploy-${process.pid}.env`);
  fs.writeFileSync(cliEnvFile, "", "utf8");
  console.log(`\n=== Deploying CLPR ${mode} on ${opts.label} (RPC ${opts.rpcUrl}) ===`);
  const result = spawnSync(
    "npm",
    ["run", "deploy", "--", mode, "--rpc-url", opts.rpcUrl, "--env-file", cliEnvFile],
    {
      cwd: opts.repoRoot,
      env: {
        ...process.env,
        BESU_RPC: opts.rpcUrl, // the deploy CLI's RPC alias
        PRIVATE_KEY: pk,
        INITIAL_OWNER: opts.owner,
        PROTOCOL_VERSION: "1",
        CHAIN_ID: opts.caip,
        ...(opts.extraEnv ?? {}),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: DEPLOY_MAX_BUFFER_BYTES,
    },
  );
  try {
    fs.rmSync(cliEnvFile, { force: true });
  } catch {
    /* best effort */
  }
  if (result.error) throw new Error(`failed to spawn npm run deploy (${opts.label}/${mode}): ${String(result.error)}`);
  if (result.status !== 0) {
    throw new Error(
      `${opts.label} ${mode} deploy exited ${result.status}\n--- stderr ---\n${result.stderr ?? ""}\n--- stdout ---\n${result.stdout ?? ""}`,
    );
  }
  // The deploy CLI prints all addresses to stdout as a single JSON object keyed
  // by env-var name (CLPR_SERVICE, ADMIN_LOGIC, …); npm prepends preamble lines,
  // so slice from the first `{` to the last `}` and JSON.parse that.
  const stdout = result.stdout ?? "";
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  let addresses: unknown;
  if (start !== -1 && end > start) {
    try {
      addresses = JSON.parse(stdout.slice(start, end + 1));
    } catch {
      /* fall through to the error below */
    }
  }
  if (!addresses || typeof addresses !== "object" || Array.isArray(addresses)) {
    throw new Error(`could not parse deployment addresses from ${opts.label}/${mode} output\n${stdout}`);
  }
  return Object.fromEntries(
    Object.entries(addresses as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** The deploy CLI of the clpr-smart-contracts checkout at `repoRoot`. */
const deployCli = (repoRoot: string): string => path.join(repoRoot, "script", "deploy", "cli.ts");

/**
 * Throws unless the checkout at `repoRoot` deploys the v2 Hiero verifier stack: a HintsVerifier and a
 * HieroVerifier that takes no trust input, each channel's anchor being proven by its config proof. An
 * earlier checkout deploys a verifier that can't verify a Hiero node's proofs, so no channel to Hiero opens.
 */
export function assertHintsV2Checkout(repoRoot: string): void {
  let source = "";
  try {
    source = fs.readFileSync(deployCli(repoRoot), "utf8");
  } catch {
    /* reported below */
  }
  if (!source.includes("HINTS_VERIFIER") && !source.includes("hintsVerifier")) {
    throw new Error(
      `clpr-smart-contracts at ${repoRoot} predates the v2 HieroVerifier (its deploy CLI, ${deployCli(repoRoot)}, ` +
        "deploys no HINTS_VERIFIER); a channel to a Hiero ledger needs it",
    );
  }
}

// The stack's contracts. The deploy CLI reuses any of them it finds in its env, so the deploy blanks them
// all: every stack is deployed whole.
const HIERO_VERIFIER_STACK_KEYS = ["HINTS_VERIFIER", "HIERO_VERIFIER"] as const;

/**
 * Deploy the v2 Hiero verifier stack (`npm run deploy -- hiero-verifier`) against an existing ClprService.
 * Returns every address it deployed, by the CLI's names, with the signature verifier also under
 * TSS_VERIFIER, the name the wiring records it by.
 */
export function deployHieroVerifierStack(opts: DeployClprCoreOpts & { clprService: string }): Record<string, string> {
  assertHintsV2Checkout(opts.repoRoot);
  const blanked = Object.fromEntries(HIERO_VERIFIER_STACK_KEYS.map((key) => [key, ""]));
  const addresses = deployClprContracts(
    { ...opts, extraEnv: { ...opts.extraEnv, ...blanked, CLPR_SERVICE: opts.clprService } },
    "hiero-verifier",
  );
  const missing = HIERO_VERIFIER_STACK_KEYS.filter((key) => !/^0x[0-9a-fA-F]{40}$/.test(addresses[key] ?? ""));
  if (missing.length > 0) {
    throw new Error(`${missing.join(", ")} missing from ${opts.label} hiero-verifier deployment output`);
  }
  return { ...addresses, TSS_VERIFIER: addresses.HINTS_VERIFIER };
}

/** Deploy CLPR core via `npm run deploy -- all`; returns the ClprService address. */
export function deployClprCore(opts: DeployClprCoreOpts): string {
  const addresses = deployClprContracts(opts, "all");
  const clprService = addresses.CLPR_SERVICE;
  if (!clprService || !/^0x[0-9a-fA-F]{40}$/.test(clprService)) {
    throw new Error(`CLPR_SERVICE missing from ${opts.label} core deployment output`);
  }
  return clprService;
}

/**
 * Deploy CLPR core unless a live one already exists at `existing` (keeps a full
 * re-run or a manual re-invocation idempotent). Gates on the ON-CHAIN code, not
 * just the env var: a stale address left in the store by a previous run points
 * at a contract that no longer exists once the network's Helm release has been
 * re-created, so trusting it would skip the deploy and fail downstream with
 * "ClprService … has no code".
 */
export async function ensureClprCore(
  provider: ethers.JsonRpcProvider,
  existing: string | undefined,
  opts: DeployClprCoreOpts,
): Promise<string> {
  if (existing) {
    const code = await provider.getCode(existing).catch(() => "0x");
    if (code && code !== "0x") {
      console.log(`${opts.label} ClprService already live at ${existing} — reusing.`);
      return existing;
    }
  }
  const addr = deployClprCore(opts);
  console.log(`${opts.label} ClprService deployed: ${addr}`);
  return addr;
}

/**
 * Verify a CLPR core actually persisted on-chain. The deploy CLI reports success
 * (and a contract address from the mined receipt) once the deploy tx mines, but
 * if the network later loses that state (pod restart / non-persistent PVC / chain
 * reset) the address has no code — which otherwise surfaces as an opaque error
 * deep in proof building. Poll briefly (tolerate RPC lag), then fail with a
 * clear, actionable diagnostic.
 *
 * Used right after a stage-3 deploy AND at the top of the stage-4 init and
 * stage-5 wiring, so starting at `init` or `connections` against a chain that
 * lost its core fails fast with a message that points back at the deploy stage.
 */
export async function assertClprCoreLive(opts: {
  provider: ethers.JsonRpcProvider;
  address: string;
  rpcUrl: string;
  deployerAddress: string;
  label: string;
  attempts: number;
  intervalMs: number;
}): Promise<void> {
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const code = await opts.provider.getCode(opts.address).catch(() => "0x");
    if (code && code !== "0x") return;
    if (attempt < opts.attempts) await new Promise((r) => setTimeout(r, opts.intervalMs));
  }
  const net = await opts.provider.getNetwork().catch(() => null);
  const block = await opts.provider.getBlockNumber().catch(() => -1);
  const nonce = await opts.provider.getTransactionCount(opts.deployerAddress).catch(() => -1);
  throw new Error(
    `${opts.label} CLPR core verification failed: no bytecode at ${opts.address} on ${opts.label} (${opts.rpcUrl}).\n` +
    `Either the stage-3 deploy never ran for this network (did you --start-at init or connections against a fresh/reset chain?), ` +
    `or ${opts.label} lost state after the deploy (pod restart / non-persistent PVC / chain reset).\n` +
    `${opts.label} chainId=${net?.chainId ?? "?"} latestBlock=${block} deployerNonce=${nonce} ` +
    `(nonce 0 => reset to genesis; high nonce => deploy ran but state vanished).\n` +
    `Re-run the deploy stage (drop --start-at, or --start-at deploy).`,
  );
}
