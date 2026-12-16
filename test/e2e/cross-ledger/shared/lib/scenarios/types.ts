/**
 * The scenario + network schema. These are plain typed data catalogs (no logic)
 * validated by `tsc --noEmit`:
 *
 *   - NetworkDef (catalog/networks.ts, re-exported here) — one entry per network
 *     the repo knows how to stand up.
 *   - Preset (catalog/presets.ts) — a named run: networks, components and suites.
 *   - ScenarioInstance (catalog/topologies.ts) — what the topology templates wire
 *     on a preset's networks.
 *   - Each product's suite files and their placement (<product>/scenarios.ts).
 */

import type { PresetDef } from "#catalog/presets.js";
import type { Component } from "#catalog/topologies.js";

export type { NetworkCreateSpec, NetworkDef, NetworkType } from "#catalog/networks.js";
export type { Preset, PresetDef } from "#catalog/presets.js";
export type { ConnectionSpec, ScenarioInstance, Topology } from "#catalog/topologies.js";
export type Product = "clpr";

/** Stage-3 additions a preset installs (catalog/topologies.ts, Component). None is defined. */
export type ExtraComponent = Component;

/**
 * How a product wires one direct pair of networks: through the wiring primitives, through scripts of
 * the pair's own, or not at all (with the reason).
 */
export type PairWiring = "primitives" | "scripts" | { unwired: string };

/** A pair the run wires on the primitives, with the connections its instances name, in instance order. */
export interface WiredPair {
  a: string;
  b: string;
  channels: string[];
}

/** What a product tells the planner about its wiring. */
export interface ProductWiring {
  /** How the pair a–b is wired when `networks` are up. */
  pair(a: string, b: string, networks: readonly string[]): PairWiring;
  /** The `wiring` subcommand's lines for the pairs the run wires on the primitives. */
  describe(pairs: readonly WiredPair[], networks: readonly string[]): string[];
}

/**
 * A step of stage 6's concurrent run (E2E_TEST_POOL_SIZE > 1). A product's phases run one after
 * another, in the order it declares them; the tracks of one phase run next to each other.
 */
export interface TestPhase {
  id: string;
  /** Why its suites can't run next to those of the other phases, or why it comes where it does. */
  reason: string;
}

/**
 * Where a test suite runs when stage 6 runs suites concurrently. A sequential run ignores it and
 * keeps the planner order. Every suite id declares one, so a new test file can't land without
 * that decision.
 */
export interface SuitePlacement {
  /** The TestPhase it runs in. */
  phase: string;
  /**
   * Suites with the same track run one after another, in planner order, in one process, so they
   * never overlap: use it for suites that depend on, or assert on, state the others change.
   * Default: a track of its own. A suite that must run alone is the only track of its phase.
   */
  track?: string;
  /**
   * The key the track sends from. "own" (default): a key derived for the track and funded before the
   * first phase (shared/lib/tx-sender.ts). "deployer": the shared deployer key, for owner-gated
   * calls. "none": the suite sends nothing from a track key (unit specs, suites that only drive a Hiero network through yahcli, suites that send from accounts of their own). Every suite in a track declares the same.
   */
  sender?: "own" | "deployer" | "none";
  /** Required with `track` or `sender: "deployer"`: what the track shares, or why it needs the owner key. */
  reason?: string;
}

/** A product's test catalog: its presets, what each suite id runs, and where it runs concurrently. */
export interface SuiteCatalog {
  product: Product;
  /** In declaration order. */
  presets: PresetDef[];
  /** Suite id → vitest target (repo-relative). */
  suiteFiles: Record<string, string>;
  /** In run order. */
  testPhases: TestPhase[];
  /** Suite id → placement. */
  suitePlacement: Record<string, SuitePlacement>;
  /** How the product wires direct pairs; a product without direct pairs has none. */
  wiring?: ProductWiring;
  /**
   * The `wiring` subcommand's lines for what a product wires per network rather than per pair, for a run of `networks` installing `components`. They follow the pairs' lines.
   */
  networkWiring?(networks: readonly string[], components: readonly string[]): string[];
}
