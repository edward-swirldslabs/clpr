/**
 * The capability registry: every `axis:value` the catalog may use, what it means, and who owns it.
 * A network declares node values as facts (catalog/networks.ts), a test case requires values in its
 * `yaml case` block (docs/test-catalog/), and anything spelled outside this registry is an error.
 *
 * Values are hierarchical paths: a requirement on a prefix (`vm:evm`) is satisfied by any value
 * below it (`vm:evm/besu`). Each owner keeps its namespace in its own file under capabilities/.
 * How to add a value: catalog/README.md.
 */

import { CLPR_AXES, CLPR_ROLES, IMPLEMENTATIONS, ROTATION_FOLLOWED_ON } from "./capabilities/clpr.js";
import { HARNESS_AXES, ROLE_AXIS } from "./capabilities/harness.js";

/** What provides a value: a network (node), a directed connection between two (edge), or the scenario as a whole. */
export type Level = "node" | "edge" | "scenario";

/** A namespace's owner. Each owns one file under capabilities/. */
export type Owner = "clpr-core" | "harness";

export interface ValueDef {
  description: string;
  /** Default "active". A provisional value names something nothing provides yet; it must be promoted or removed by `expires`. */
  status?: "active" | "provisional" | "deprecated";
  /** YYYY-MM-DD; required on a provisional value. */
  expires?: string;
  /** On a deprecated value: its successor, so references to the old value still resolve. */
  replacedBy?: string;
}

export interface AxisDef {
  level: Level;
  owner: Owner;
  description: string;
  /** A network (or scenario) may hold several values at once, e.g. token: erc20 + hts. */
  multi?: boolean;
  /** Included in a case's sensitivity when the case declares no `varies`. */
  defaultSensitive: boolean;
  values: Record<string, ValueDef>;
}

export const CAPABILITIES = {
  ...HARNESS_AXES,
  role: { ...ROLE_AXIS, values: { ...CLPR_ROLES } },
  ...CLPR_AXES,
} as const satisfies Record<string, AxisDef>;

export type Axis = keyof typeof CAPABILITIES;

/** The registered values of one axis, e.g. ValueOf<"vm"> = "evm/besu" | "evm/geth" | "evm/hiero". */
export type ValueOf<A extends Axis> = Extract<keyof (typeof CAPABILITIES)[A]["values"], string>;

export { IMPLEMENTATIONS, ROTATION_FOLLOWED_ON };
export type { Implementation } from "./capabilities/clpr.js";
