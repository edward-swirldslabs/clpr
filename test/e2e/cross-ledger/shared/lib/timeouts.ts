/**
 * timeouts.ts — single source of truth for every poll interval, retry
 * attempt-count, and wait ceiling the TS setup/deploy scripts use.
 *
 * Every constant is overridable via its env var for one-off tuning without
 * editing code; the defaults below are what everybody gets otherwise, so
 * there is exactly one place to change them for the whole harness.
 *
 * Values fall into two buckets:
 *   - ceilings on genuinely slow, real external state (tx confirmation,
 *     nonce desync recovery, flaky port-forwarded RPC) — left at their
 *     proven defaults.
 *   - poll intervals/attempt-counts for conditions that are normally true
 *     almost immediately locally (Mirror Node contract-id ingestion, besu2
 *     code presence) — the ceiling (attempts × interval) is unchanged, but
 *     nothing here was tightened blindly; see each constant's comment.
 */

function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ── Transaction / deployment confirmation (lib/evm-signer.ts) ──────────────
export const TX_WAIT_TIMEOUT_MS = envInt("CLPR_TX_WAIT_TIMEOUT_MS", 30_000);
export const TX_TIMEOUT_RECHECK_ATTEMPTS = envInt("CLPR_TX_TIMEOUT_RECHECK_ATTEMPTS", 4);
export const TX_TIMEOUT_RECHECK_DELAY_MS = envInt("CLPR_TX_TIMEOUT_RECHECK_DELAY_MS", 5_000);

// ── ethers provider polling (lib/chains.ts) ─────────────────────────────────
// ethers polls every 4s by default, so each tx.wait() took >= 4s even on Besu's
// 1s blocks.
export const RPC_POLLING_INTERVAL_MS = envInt("CLPR_RPC_POLLING_INTERVAL_MS", 250);

// ── Nonce-desync retry (lib/evm-signer.ts withNonceRetry) ───────────────────
export const NONCE_RETRY_ATTEMPTS = envInt("CLPR_NONCE_RETRY_ATTEMPTS", 6);
export const NONCE_RETRY_DELAY_MS = envInt("CLPR_NONCE_RETRY_DELAY_MS", 2_000);

// ── Mirror Node contract-id resolution poll ─────────────────────────────────
// Used by resolveHieroContractId (shared/lib/chains.ts).
export const MIRROR_CONTRACT_ID_POLL_ATTEMPTS = envInt("CLPR_MIRROR_CONTRACT_ID_POLL_ATTEMPTS", 60);
export const MIRROR_CONTRACT_ID_POLL_INTERVAL_MS = envInt("CLPR_MIRROR_CONTRACT_ID_POLL_INTERVAL_MS", 2_000);

// ── CLPR core on-chain code presence check (lib/deploy-clpr-core.ts
//    assertClprCoreLive; used by the besu2 deploy/wiring scripts) ──
export const BESU2_CODE_CHECK_ATTEMPTS = envInt("CLPR_BESU2_CODE_CHECK_ATTEMPTS", 5);
export const BESU2_CODE_CHECK_INTERVAL_MS = envInt("CLPR_BESU2_CODE_CHECK_INTERVAL_MS", 2_000);

// ── Flaky RPC-through-port-forward retry (lib/qbft-config-proof.ts withRetry) ─
export const QBFT_RPC_RETRY_ATTEMPTS = envInt("CLPR_QBFT_RPC_RETRY_ATTEMPTS", 5);
export const QBFT_RPC_RETRY_DELAY_MS = envInt("CLPR_QBFT_RPC_RETRY_DELAY_MS", 1_500);

// ── Ledger config StateProof poll (shared/lib/hiero-proofs.ts) ──────
// ClprGetLedgerConfigurationHandler documents that
// configurationStateProof comes back empty "when no signed block snapshot is
// available yet — clients should retry": BlockProvenStateAccessor pairs a
// freshly-hashed state with its block's TSS signature within a fixed,
// non-configurable 30s TTL, and periodic full-state snapshot writes have been
// observed taking 40-80s (vs. the ~30s steady state) during a node's first
// ~20-25 minutes of uptime — confirmed against real CI runs on both this repo
// and main, not merely suspected. The ceiling comfortably covers that.
export const LEDGER_CONFIG_PROOF_TIMEOUT_MS = envInt("LEDGER_CONFIG_PROOF_TIMEOUT_MS", 120_000);
// Each attempt also re-submits update-ledger-configuration (see hiero-proofs.ts),
// so this stays a few seconds long.
export const LEDGER_CONFIG_PROOF_INTERVAL_MS = envInt("LEDGER_CONFIG_PROOF_INTERVAL_MS", 5_000);
