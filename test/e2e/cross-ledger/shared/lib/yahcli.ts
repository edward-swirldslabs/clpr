/**
 * yahcli wrapper.
 *
 * Mirrors the `yh()` helper of hiero-consensus-node's hedera-node/yahcli/run-clpr-end-to-end.sh:
 *   - runs the launcher with the project's config/working-dir always prepended,
 *   - tees stdout/stderr to .run-logs/<label>.log,
 *   - throws on non-zero exit or any line matching /^\.!\. FAILED|^FAILED /.
 *
 * The payer account id is the alias-bound Hedera account created by Solo's
 * `solo ledger account create` and persisted as HIERO_DEPLOYER_ACCOUNT_ID in
 * .env by setup-hiero.sh.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PROJECT_DIR, SHARED_FIXTURES_DIR, hieroDir, yahcliDir } from "./paths.js";
import { spawnCapture, type CapturedProcess } from "./spawn-capture.js";

// yahcli working dir holds the generated payer keys (localhost/keys/...), written
// by create-network-hiero-single-node.sh. The config template is committed under
// shared/fixtures; yahcli takes -c (config) and -w (working dir) separately, so no
// symlink is needed. Logs go to the current product's runtime log dir.
const FIXTURES_DIR = yahcliDir();
// YAHCLI_LOG_DIR lets a concurrent test track keep its yahcli output out of the shared log dir.
const LOG_DIR = process.env.YAHCLI_LOG_DIR ?? process.env.RUN_LOGS_DIR ?? path.resolve(PROJECT_DIR, "clpr/runtime/logs");
const CONFIG_PATH = path.resolve(SHARED_FIXTURES_DIR, "yahcli-config.yml");

function yahcliLauncher(override?: string): string {
  // An explicit override wins.
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`yahcli launcher not found at ${override}`);
    }
    return override;
  }
  const fromEnv = process.env.YAHCLI_LAUNCHER;
  if (fromEnv) return fromEnv;
  const hiero = hieroDir();
  const def = path.resolve(hiero, "hedera-node/yahcli/yahcli");
  if (!fs.existsSync(def)) {
    throw new Error(`yahcli launcher not found at ${def}; build it with: (cd ${hiero} && ./gradlew :yahcli:copyYahCli)`);
  }
  return def;
}

/** The clpr commit-reveal channel commands of a yahcli build from before create-channel, which createChannelDialect refuses. */
export interface CommitRevealDialect {
  registerChannel: string;
  completeChannel: string;
  channelIdFlag: string;
}

/** The one-transaction channel command of a yahcli build that has it (recent hiero-consensus-node). */
export interface CreateChannelDialect {
  createChannel: string;
  channelIdFlag: string;
}

/** Names the clpr channel commands take in a given yahcli build (see clprDialect). */
export type ClprDialect = CommitRevealDialect | CreateChannelDialect;

const CHANNEL_DIALECT: CommitRevealDialect = {
  registerChannel: "register-channel",
  completeChannel: "complete-channel",
  channelIdFlag: "--channel-id",
};

const CREATE_CHANNEL_DIALECT: CreateChannelDialect = {
  createChannel: "create-channel",
  channelIdFlag: "--channel-id",
};

const clprHelpCache = new Map<string, string>();

/** The launcher's `clpr help` listing, spawned once per launcher path. */
function clprHelp(bin: string): string {
  const cached = clprHelpCache.get(bin);
  if (cached !== undefined) return cached;
  const r = spawnSync(bin, ["-c", CONFIG_PATH, "-w", FIXTURES_DIR, "clpr", "help"], {
    cwd: FIXTURES_DIR,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) {
    throw new Error(`could not probe the clpr commands of ${bin}: ${r.error.message}`);
  }
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  clprHelpCache.set(bin, out);
  return out;
}

/**
 * Pure detection half of clprDialect, split out for the unit spec. Matches the
 * picocli subcommand column only (line-anchored), so prose in a command
 * description that names a command cannot flip detection.
 */
export function detectClprDialect(helpText: string): ClprDialect | null {
  if (/^\s+create-channel\b/m.test(helpText)) return CREATE_CHANNEL_DIALECT;
  if (/^\s+register-channel\b/m.test(helpText)) return CHANNEL_DIALECT;
  return null;
}

/**
 * The commit-reveal command names the launcher's yahcli takes, probed from its
 * `clpr help` output. Each ledger is driven by the yahcli built from its own
 * repo, so a build whose command set the harness doesn't know fails here,
 * naming the launcher, rather than in the first command that uses it.
 * Memoized per launcher path.
 */
export function clprDialect(launcher?: string): ClprDialect {
  const bin = yahcliLauncher(launcher);
  const out = clprHelp(bin);
  const dialect = detectClprDialect(out);
  if (!dialect) {
    throw new Error(`could not detect the clpr dialect of ${bin} from 'clpr help':\n${tail(out, 20)}`);
  }
  return dialect;
}

/** clprDialect, for a launcher whose ledger opens a channel in one createChannel transaction. */
export function createChannelDialect(launcher?: string): CreateChannelDialect {
  const dialect = clprDialect(launcher);
  if (!("createChannel" in dialect)) {
    throw new Error(`${yahcliLauncher(launcher)} has no create-channel; it opens channels with ${dialect.registerChannel}`);
  }
  return dialect;
}

/**
 * Pure detection half of clprSupportsEndpointManifest, split out for the unit
 * spec. Same line-anchored subcommand-column rule as detectClprDialect.
 */
export function detectEndpointManifestSupport(helpText: string): boolean {
  return /^\s+get-endpoint-manifest\b/m.test(helpText);
}

/**
 * Whether this yahcli build speaks the endpoint manifest. `clpr get-endpoint-manifest`
 * comes with an `--endpoint-manifest-proof[-hex]` on channel creation, so the
 * subcommand's presence is the single signal for both: a build that lists it takes
 * the peer's manifest proof, and a build that doesn't list it has no such
 * option at all. Probing tracks each launcher independently, like clprDialect. Memoized per launcher path.
 */
export function clprSupportsEndpointManifest(launcher?: string): boolean {
  return detectEndpointManifestSupport(clprHelp(yahcliLauncher(launcher)));
}

function payerAccountId(): string {
  const id = process.env.HIERO_DEPLOYER_ACCOUNT_ID;
  if (!id) {
    throw new Error("HIERO_DEPLOYER_ACCOUNT_ID is not set — setup-hiero.sh writes it after solo ledger account create");
  }
  return id;
}

/** Hiero genesis treasury (0.0.2). */
export const ADMIN_PAYER = "2";

/** Hiero system-account ceiling. */
export const SYSTEM_ACCOUNT_MAX = 1000;

/**
 * The `clpr` subcommands that must be signed by a system account on every network: the ledger configuration
 * is the network's own, and closing a channel is an operator action. Everything else is a user operation on
 * the Hiero network and must run (and so be proven to work) under an ordinary key.
 */
export const CLPR_ADMIN_SUBCOMMANDS: readonly string[] = [
  "update-ledger-configuration",
  "close-channel",
  "delete-channel",
];

/** `accounts` subcommands that are network setup: creating and funding accounts, and probing one before it exists. */
const SETUP_ACCOUNT_SUBCOMMANDS: readonly string[] = ["create", "send", "info"];

/**
 * Throws when a call asks for a system payer without being privileged by design: an admin
 * `clpr` subcommand or an `accounts` setup command. Queries and every other call must pay from a
 * user account (see hiero-user-accounts.ts), so a flow a real user runs cannot pass only because
 * the treasury paid for it.
 */
export function assertAdminPayerAllowed(args: readonly string[], payer: string, network: string): void {
  if (!/^\d+$/.test(payer) || Number(payer) > SYSTEM_ACCOUNT_MAX) return;
  const [group, sub] = args;
  if (group === "accounts" && sub !== undefined && SETUP_ACCOUNT_SUBCOMMANDS.includes(sub)) return;
  const admin = CLPR_ADMIN_SUBCOMMANDS;
  if (group === "clpr" && sub !== undefined && admin.includes(sub)) return;
  throw new Error(
    `yahcli ${args.slice(0, 2).join(" ")} on ${network} must not use the system payer 0.0.${payer}: only ` +
      `${[...admin.map((c) => `clpr ${c}`), ...SETUP_ACCOUNT_SUBCOMMANDS.map((c) => `accounts ${c}`)].join(", ")} need it. ` +
      "Pay from a user account (see hiero-user-accounts.ts).",
  );
}

export interface YahcliResult {
  stdout: string;
  stderr: string;
  combined: string;
  logPath: string;
}

export interface YahcliOptions {
  /**
   * Override the payer account number (without "0.0." prefix). Defaults to
   * HIERO_DEPLOYER_ACCOUNT_ID. Pass ADMIN_PAYER ("2", the genesis treasury) only for the
   * calls assertAdminPayerAllowed lets a system account make; any other call with a system payer throws.
   */
  payer?: string;
  /**
   * Override the yahcli network (`-n` flag). Defaults to `localhost` (Hiero).
   * The network must exist in shared/fixtures/yahcli-config.yml.
   */
  network?: string;
  /**
   * Override the yahcli launcher binary. Defaults to YAHCLI_LAUNCHER or the
   * hiero-consensus-node yahcli.
   */
  launcher?: string;
}

interface YahcliInvocation {
  launcher: string;
  fullArgs: string[];
  logPath: string;
}

/** Validate the environment and build the launcher + argv + log path for one yahcli call. */
function prepareYahcli(label: string, args: string[], options: YahcliOptions): YahcliInvocation {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${label}.log`);
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Missing ${CONFIG_PATH} — should be checked into the repo`);
  }

  const payer = options.payer ?? payerAccountId();
  const network = options.network ?? "localhost";
  const launcher = yahcliLauncher(options.launcher);
  assertAdminPayerAllowed(args, payer, network);
  const fullArgs = [
    "-c", CONFIG_PATH,
    "-w", FIXTURES_DIR,
    "-n", network,
    "-p", payer,
    ...args,
  ];

  // spawnSync reports a missing `cwd` as ENOENT naming the COMMAND, not the directory, so an
  // unprovisioned runtime reads as "yahcli launcher not found" and sends you hunting for a jar
  // that is sitting right where it should be. Say what is actually missing.
  if (!fs.existsSync(FIXTURES_DIR)) {
    throw new Error(
      `[yahcli ${label}] working directory does not exist: ${FIXTURES_DIR}\n` +
        "  This is the yahcli runtime dir, created by setup — not a problem with the launcher.\n" +
        "  Run the product setup first (e.g. `npm run clpr:setup`), or set $YAHCLI_DIR.",
    );
  }
  return { launcher, fullArgs, logPath };
}

const YAHCLI_MAX_ATTEMPTS = 5;

type YahcliAttempt = CapturedProcess;

/** "ok", or the backoff before the next attempt, or "fail" (not transient, or out of attempts). */
function judgeYahcliAttempt(attempt: YahcliAttempt, attemptNumber: number): "ok" | "fail" | number {
  const combined = attempt.stdout + attempt.stderr;
  if (!attempt.error && attempt.status === 0 && !/^(\.!\. FAILED|FAILED )/m.test(combined)) return "ok";
  // Retry only on transient Hedera node throttles. BUSY = node-level throttle,
  // PLATFORM_NOT_ACTIVE / PLATFORM_TRANSACTION_NOT_CREATED = node still booting.
  // DUPLICATE_TRANSACTION = concurrent yahcli calls with one payer derived the same transaction
  // id; the precheck rejected this copy unexecuted, so a retry (new id) is safe.
  const transient = /\b(BUSY|PLATFORM_NOT_ACTIVE|PLATFORM_TRANSACTION_NOT_CREATED|DUPLICATE_TRANSACTION)\b/.test(combined);
  if (!transient || attemptNumber === YAHCLI_MAX_ATTEMPTS) return "fail";
  return 1000 * 2 ** (attemptNumber - 1); // 1s, 2s, 4s, 8s
}

function yahcliFailure(label: string, attempt: YahcliAttempt, logPath: string): Error {
  const combined = attempt.stdout + attempt.stderr;
  if (attempt.error) {
    return new Error(`[yahcli ${label}] spawn failed: ${attempt.error.message}\nLog: ${logPath}`);
  }
  if (attempt.status !== 0) {
    return new Error(`[yahcli ${label}] exited ${attempt.status}\nLog: ${logPath}\n--- tail ---\n${tail(combined, 40)}`);
  }
  return new Error(`[yahcli ${label}] reported FAILED\nLog: ${logPath}\n--- tail ---\n${tail(combined, 40)}`);
}

function attemptLabel(label: string, attemptNumber: number): string {
  return attemptNumber === 1 ? label : `${label} (retry ${attemptNumber - 1}/${YAHCLI_MAX_ATTEMPTS - 1})`;
}

/**
 * Invoke yahcli with the project's config + payer + network defaults baked in.
 * Subcommand args go in `args`. `label` controls the log filename.
 */
export function yahcli(label: string, args: string[], options: YahcliOptions = {}): YahcliResult {
  const { launcher, fullArgs, logPath } = prepareYahcli(label, args, options);
  for (let attemptNumber = 1; ; attemptNumber++) {
    console.log(`[yahcli ${attemptLabel(label, attemptNumber)}] ${launcher} ${fullArgs.join(" ")}`);
    const r = spawnSync(launcher, fullArgs, {
      cwd: FIXTURES_DIR,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    const attempt: YahcliAttempt = { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status, error: r.error ?? null };
    fs.writeFileSync(logPath, attempt.stdout + attempt.stderr);
    const verdict = judgeYahcliAttempt(attempt, attemptNumber);
    if (verdict === "ok") return { stdout: attempt.stdout, stderr: attempt.stderr, combined: attempt.stdout + attempt.stderr, logPath };
    if (verdict === "fail") throw yahcliFailure(label, attempt, logPath);
    console.log(`[yahcli ${label}] transient failure detected — sleeping ${verdict}ms then retrying`);
    const t0 = Date.now();
    while (Date.now() - t0 < verdict) { /* busy wait — spawnSync is sync */ }
  }
}

/** `yahcli` without blocking the event loop, so independent calls (and other async work) overlap. */
export async function yahcliAsync(label: string, args: string[], options: YahcliOptions = {}): Promise<YahcliResult> {
  const { launcher, fullArgs, logPath } = prepareYahcli(label, args, options);
  for (let attemptNumber = 1; ; attemptNumber++) {
    console.log(`[yahcli ${attemptLabel(label, attemptNumber)}] ${launcher} ${fullArgs.join(" ")}`);
    const attempt = await spawnCapture(launcher, fullArgs, { cwd: FIXTURES_DIR });
    fs.writeFileSync(logPath, attempt.stdout + attempt.stderr);
    const verdict = judgeYahcliAttempt(attempt, attemptNumber);
    if (verdict === "ok") return { stdout: attempt.stdout, stderr: attempt.stderr, combined: attempt.stdout + attempt.stderr, logPath };
    if (verdict === "fail") throw yahcliFailure(label, attempt, logPath);
    console.log(`[yahcli ${label}] transient failure detected — sleeping ${verdict}ms then retrying`);
    await new Promise((resolve) => setTimeout(resolve, verdict));
  }
}

function tail(s: string, n: number): string {
  const lines = s.split("\n");
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}
