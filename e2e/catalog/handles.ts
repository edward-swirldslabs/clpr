/**
 * The handle implementations: for each role value, the product-layer implementations of its handle,
 * and the node values a network must provide for each. A migrated test reaches a bound network only
 * through its role's handle, so a binding whose network no implementation fits is ineligible: the test
 * code can't run there at all. It is never a probe, and the gap report names what is missing.
 *
 * Data only, so the catalog engine reads it without importing product code. Each product builds the
 * implementations it lists here (its `loadRoleHandles`), and its builder table is typed to cover every
 * one. A role value with no entry has no handles yet, so its cases aren't filtered by it.
 *
 * Implementations are tried in the order listed. How to add one: catalog/README.md, "Handle
 * implementations".
 */

import type { ValueOf } from "./capabilities.js";

export interface HandleImplementation {
  description: string;
  /** Node values the network must provide; an undeclared axis doesn't count. */
  requires: readonly string[];
}

export const HANDLES = {
  "clpr/endpoint": {
    solidity: {
      description: "An endpoint whose CLPR service is the Solidity ClprService: its applications and the service, over JSON-RPC.",
      requires: ["clpr-service:solidity", "interface:evm"],
    },
    hiero: {
      description:
        "Hiero's native CLPR service: applications on its EVM, reached over JSON-RPC, send through the service's system contract.",
      requires: ["clpr-service:native/hcn", "interface:evm"],
    },
  },
} as const satisfies Partial<Record<ValueOf<"role">, Record<string, HandleImplementation>>>;

/** A role value that has handle implementations. */
export type HandleKind = keyof typeof HANDLES;

/** The implementation ids of one kind, e.g. ImplementationOf<"clpr/endpoint"> = "solidity" | "hiero". */
export type ImplementationOf<K extends HandleKind> = Extract<keyof (typeof HANDLES)[K], string>;
