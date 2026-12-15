/**
 * Naming why a CLPR send failed: the revert decoded against the CLPR errors, and a tally of the
 * reasons for logging. The burst and load suites (burst-sender.ts, load/stress.test.ts) and the bundle
 * capture use them.
 */

import { ethers } from "ethers";
import { getClprErrorAbi } from "#shared/abis.js";

// Custom errors ClprService / MessagingLogic can revert with (centralized in
// scripts/lib/abis.ts) — the merged ClprService ABI only carries events, so we
// decode revert reasons separately. Built lazily to honor abis.ts's contract
// (no artifact reads at module import): an eager load against a
// clpr-smart-contracts checkout that lacks the artifact would fail the whole
// importing test file instead of just degrading the decode.
let clprErrorInterface: ethers.Interface | null | undefined;
function clprErrors(): ethers.Interface | null {
  if (clprErrorInterface === undefined) {
    try {
      clprErrorInterface = new ethers.Interface(getClprErrorAbi());
    } catch (error) {
      console.warn(
        `[relay-drive] CLPR error ABI unavailable (${(error as Error).message.split("\n")[0]}) — ` +
          "revert names degrade to shortMessage/code",
      );
      clprErrorInterface = null;
    }
  }
  return clprErrorInterface;
}

/** Pull the most descriptive reason we can out of a thrown send error. */
export function decodeError(err: unknown): string {
  const e = err as {
    data?: unknown;
    info?: { error?: { data?: unknown } };
    revert?: { name?: string } | null;
    shortMessage?: string;
    code?: string;
    message?: string;
  };
  if (e?.revert?.name) return e.revert.name;
  const data = e?.data ?? e?.info?.error?.data;
  if (typeof data === "string" && data.startsWith("0x")) {
    try {
      const parsed = clprErrors()?.parseError(data);
      if (parsed) return parsed.name;
    } catch {
      // not a known CLPR error — fall through
    }
  }
  if (e?.shortMessage) return e.shortMessage;
  if (e?.code) return String(e.code);
  return e?.message ? e.message.slice(0, 80) : "unknown";
}

/** Render an error tally for logging, most-frequent first. */
export function summarizeErrors(errors: Map<string, number>): string {
  if (errors.size === 0) return "none";
  return [...errors.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${reason} ×${n}`)
    .join(", ");
}
