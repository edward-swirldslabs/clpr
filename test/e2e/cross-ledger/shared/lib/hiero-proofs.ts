/**
 * A Hiero-based ledger's signed ledger configuration and endpoint manifest, as its node proves them: the
 * proofs a peer's verifier takes at createChannel. Read here raw (a Hiero-based verifier) or framed for
 * the v2 `HieroVerifier` on an EVM chain.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { frameHieroProofForV2 } from "#shared/hiero-v2-proof.js";
import { retryUntilSuccess } from "#shared/retry.js";
import { LEDGER_CONFIG_PROOF_INTERVAL_MS, LEDGER_CONFIG_PROOF_TIMEOUT_MS } from "#shared/timeouts.js";
import { ADMIN_PAYER, yahcli } from "#shared/yahcli.js";

/** The CLPR service address a Hiero-based ledger proves in its configuration and its endpoint manifest. */
export const HIERO_CLPR_SERVICE_ADDRESS = "0x000000000000000000000000000000000000016e";

/** Where a ledger's proofs are queried, and how. */
export interface HieroProofSource {
  /** The yahcli network (`-n`). */
  network: string;
  /** The payer of the two queries; yahcli's default payer when unset. */
  payer?: string;
  /** The yahcli that queries the configuration; the default yahcli when unset. */
  configLauncher?: string;
  /** The yahcli that queries the endpoint manifest; the default yahcli when unset. */
  manifestLauncher?: string;
  /**
   * A ledger configuration that `update-ledger-configuration` re-submits before every configuration query.
   * A node pairs a configuration with a block signature only for a block that holds a transaction, so on a
   * ledger with no traffic of its own the update is what gives each attempt a fresh signed snapshot.
   */
  refreshConfigPath?: string;
  /** The payer of that update, which is admin-only. */
  adminPayer?: string;
}

export interface HieroProofHex {
  configProof: string;
  manifestProof: string;
}

/**
 * One query of `source`'s signed ledger configuration, written to `outPath` (its JSON next to it). Throws if
 * the node returns no proof, or a configuration without a trust anchor id: it has no signed snapshot yet.
 */
export function queryHieroLedgerConfigProof(source: HieroProofSource, label: string, outPath: string): string {
  const { network, refreshConfigPath } = source;
  const observedPath = `${outPath}.json`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (refreshConfigPath) {
    if (!fs.existsSync(refreshConfigPath)) throw new Error(`${label}: ledger configuration missing at ${refreshConfigPath}`);
    yahcli(`${label}-update`, ["clpr", "update-ledger-configuration", "--config-file", refreshConfigPath], {
      payer: source.adminPayer ?? ADMIN_PAYER,
      network,
      launcher: source.configLauncher,
    });
  }

  fs.rmSync(outPath, { force: true });
  fs.rmSync(observedPath, { force: true });
  yahcli(label, ["clpr", "get-ledger-configuration", "--out", observedPath, "--proof-path", outPath], {
    payer: source.payer,
    network,
    launcher: source.configLauncher,
  });
  if (!nonEmpty(outPath)) {
    throw new Error(
      `${label}: get-ledger-configuration wrote an empty proof at ${outPath}: ${network} has no signed configuration ` +
        "snapshot yet (no TSS block signature, or no update-ledger-configuration on it)",
    );
  }
  if (!nonEmpty(observedPath)) throw new Error(`${label}: the observed ledger configuration is empty at ${observedPath}`);
  const observed = JSON.parse(fs.readFileSync(observedPath, "utf8")) as { configuration?: { initial_trust_anchor_id?: string } };
  if (!observed.configuration?.initial_trust_anchor_id) {
    throw new Error(`${label}: the ledger configuration has no initial_trust_anchor_id yet: TSS has not produced a ledger id for ${network}`);
  }
  return outPath;
}

/**
 * `source`'s signed ledger configuration, written to `outPath`, queried until the node returns one. With
 * `refreshConfigPath`, each attempt re-submits the configuration first.
 */
export function fetchHieroLedgerConfigProof(source: HieroProofSource, label: string, outPath: string): string {
  return retryUntilSuccess(() => queryHieroLedgerConfigProof(source, label, outPath), {
    label,
    timeoutMs: LEDGER_CONFIG_PROOF_TIMEOUT_MS,
    intervalMs: LEDGER_CONFIG_PROOF_INTERVAL_MS,
  });
}

/**
 * One query of `source`'s endpoint manifest and its proof, written to `outPath` (its JSON next to it). The
 * proof is built from the node's latest signed snapshot, so it is taken right after the configuration proof,
 * and a caller that retries retries the pair. Throws on what every peer's verifier rejects: an empty proof,
 * a manifest at version 0, or a manifest whose service address isn't the one the configuration proves.
 */
export function fetchHieroManifestProof(source: HieroProofSource, label: string, outPath: string): string {
  const { network } = source;
  const observedPath = `${outPath}.json`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.rmSync(outPath, { force: true });
  fs.rmSync(observedPath, { force: true });
  yahcli(label, ["clpr", "get-endpoint-manifest", "--out", observedPath, "--proof-path", outPath], {
    payer: source.payer,
    network,
    launcher: source.manifestLauncher,
  });

  // get-endpoint-manifest only warns (exit 0) when the proof comes back empty.
  if (!nonEmpty(outPath)) {
    throw new Error(`${label}: get-endpoint-manifest wrote an empty proof at ${outPath}: ${network} has no signed snapshot to prove its manifest against yet`);
  }
  if (!nonEmpty(observedPath)) throw new Error(`${label}: the observed endpoint manifest is empty at ${observedPath}`);
  // proto3 JSON: uint64 prints as a string, bytes as base64, and defaults are omitted.
  const observed = JSON.parse(fs.readFileSync(observedPath, "utf8")) as {
    manifest?: { version?: string | number; service_address?: string; endpoints?: unknown[] };
  };
  const version = BigInt(observed.manifest?.version ?? 0);
  if (version < 1n) throw new Error(`${label}: ${network}'s endpoint manifest is at version ${version}, which a peer's verifier rejects`);
  const serviceAddress = ethers.hexlify(ethers.decodeBase64(observed.manifest?.service_address ?? ""));
  if (serviceAddress !== HIERO_CLPR_SERVICE_ADDRESS) {
    throw new Error(
      `${label}: ${network}'s endpoint manifest names service ${serviceAddress}, not ${HIERO_CLPR_SERVICE_ADDRESS}, ` +
        "the one its configuration proves; a peer's verifier rejects it",
    );
  }
  console.log(`  ${network} endpoint manifest: version ${version}, ${observed.manifest?.endpoints?.length ?? 0} endpoint(s)`);
  return outPath;
}

/**
 * `source`'s configuration and endpoint-manifest proofs, framed for the v2 verifier. The two come from one
 * snapshot only if taken close together, so the pair is retried as a unit until both pass their checks.
 */
export function fetchFramedHieroProofs(source: HieroProofSource, label: string): HieroProofHex {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hiero-proofs-"));
  const configFile = path.join(dir, "config-state-proof.bin");
  const manifestFile = path.join(dir, "manifest-state-proof.bin");
  const framed = (file: string): string => ethers.hexlify(frameHieroProofForV2(Uint8Array.from(fs.readFileSync(file))));
  return retryUntilSuccess(
    () => ({
      configProof: framed(queryHieroLedgerConfigProof(source, `${label}-config`, configFile)),
      manifestProof: framed(fetchHieroManifestProof(source, `${label}-manifest`, manifestFile)),
    }),
    { label, timeoutMs: LEDGER_CONFIG_PROOF_TIMEOUT_MS, intervalMs: LEDGER_CONFIG_PROOF_INTERVAL_MS },
  );
}

function nonEmpty(file: string): boolean {
  return fs.existsSync(file) && fs.statSync(file).size > 0;
}
