/**
 * CLPR transactions and queries on the Hiero network (hiero1), through the hiero-consensus-node yahcli.
 *
 * Hiero exposes CLPR over HAPI gRPC only: its EVM surface is the 0x16e precompile behind the
 * send-message wrapper, with no getters. So a test that closes a channel, expects a rejection or
 * reads the ledger configuration goes through `yahcli clpr <subcommand>`.
 *
 * `shared/lib/yahcli.ts` throws on any FAILED line, which suits setup. A test that expects a
 * rejection needs the code instead, so `hieroClprTxn` returns the outcome either way and only
 * throws when yahcli printed no outcome line at all (spawn failure, bad arguments).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { yahcliAsync, type YahcliOptions } from "#shared/yahcli.js";

export interface HieroClprOutcome {
  ok: boolean;
  /** Precheck code, e.g. `OK` or `CLPR_NOT_ENABLED`. */
  precheck: string;
  /** Receipt status, or `n/a` when the transaction never reached consensus. */
  status: string;
  /** The code that decided the outcome: the precheck when it rejected, the receipt status otherwise. */
  code: string;
  /** yahcli's combined output, for failure messages. */
  output: string;
}

// ClprOutcome.reportTxn: "SUCCESS - <action> (precheck=OK, status=SUCCESS)" or
// "FAILED - <action> (precheck=<code>, status=<code>|n/a)".
const OUTCOME_RE = /\b(SUCCESS|FAILED) - [^\n]*\(precheck=([A-Za-z0-9_]+), status=([A-Za-z0-9_/]+)\)/g;

/** The last CLPR transaction outcome line in yahcli output, or null if there is none. */
export function parseClprOutcome(output: string): Omit<HieroClprOutcome, "output"> | null {
  const matches = [...output.matchAll(OUTCOME_RE)];
  const last = matches.at(-1);
  if (!last) return null;
  const [, verdict, precheck, status] = last;
  const code = precheck !== "OK" || status === "n/a" ? precheck : status;
  return { ok: verdict === "SUCCESS", precheck, status, code };
}

/** yahcli's log for a failed call: the error names it as `Log: <path>`. */
function outputOfFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const logPath = /^Log: (.+)$/m.exec(message)?.[1];
  return logPath && fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : message;
}

/**
 * Submit `yahcli clpr <subcommand> <args>` and return its outcome, success or not.
 * Transient node throttles (BUSY, ...) are retried by `yahcliAsync` before this returns.
 */
export async function hieroClprTxn(
  label: string,
  subcommand: string,
  args: string[],
  options: YahcliOptions = {},
): Promise<HieroClprOutcome> {
  let output: string;
  try {
    output = (await yahcliAsync(label, ["clpr", subcommand, ...args], options)).combined;
  } catch (err) {
    output = outputOfFailure(err);
  }
  const outcome = parseClprOutcome(output);
  if (!outcome) {
    throw new Error(`[${label}] yahcli clpr ${subcommand} printed no outcome line:\n${output.slice(-4000)}`);
  }
  return { ...outcome, output };
}

/** Run a `yahcli clpr get-*` query that writes its JSON to `--out`, and parse it. */
async function hieroClprQuery<T>(label: string, subcommand: string, options: YahcliOptions): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hiero-clpr-"));
  const out = path.join(dir, `${subcommand}.json`);
  try {
    await yahcliAsync(label, ["clpr", subcommand, "--include-defaults", "--out", out], options);
    return JSON.parse(fs.readFileSync(out, "utf8")) as T;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** proto3 JSON of a ClprLedgerConfiguration (field names as in the .proto). */
export type ClprLedgerConfigurationJson = Record<string, unknown>;

/** `ClprService.getLedgerConfiguration` on Hiero: the configuration and its base64 state proof. */
export function getHieroLedgerConfiguration(
  options: YahcliOptions = {},
): Promise<{ configuration: ClprLedgerConfigurationJson; configurationStateProof: string }> {
  return hieroClprQuery("hiero-clpr-get-ledger-configuration", "get-ledger-configuration", options);
}

/** `ClprService.getEndpointManifest` on Hiero: the manifest, whether it is finalized, and its proof. */
export function getHieroEndpointManifest(
  options: YahcliOptions = {},
): Promise<{ finalized: boolean; manifest: Record<string, unknown>; manifestStateProof: string }> {
  return hieroClprQuery("hiero-clpr-get-endpoint-manifest", "get-endpoint-manifest", options);
}
