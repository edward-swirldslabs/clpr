/**
 * The harness maintainers' namespaces: how networks run and are reached, what a scenario wires and
 * drives, and who provisions a network. A new axis anywhere in the registry also needs their review.
 */

import type { AxisDef } from "../capabilities.js";

export const HARNESS_AXES = {
  vm: {
    level: "node",
    owner: "harness",
    description: "The EVM a network's contracts run in. Each flavor has quirks of its own, so cases are sensitive to it by default.",
    defaultSensitive: true,
    values: {
      "evm/besu": { description: "Besu's EVM." },
      "evm/geth": { description: "go-ethereum's EVM." },
      "evm/hiero": {
        description:
          "Hiero's smart-contract service, reached through the Hiero JSON-RPC relay. Its quirks: a 4M gasLimit cap, " +
          "eth_estimateGas reverting without data, and value in weibars over JSON-RPC but tinybars inside the EVM.",
      },
    },
  },
  interface: {
    level: "node",
    owner: "harness",
    description:
      "How the harness reaches a network. Derived from the network's type, never declared, so it is never unknown. " +
      "A case that uses a handle facet requires the facet's interface on that role.",
    multi: true,
    defaultSensitive: false,
    values: {
      evm: { description: "Ethereum JSON-RPC." },
      hapi: { description: "Hiero's native API over gRPC: the Hiero SDK and yahcli." },
      beacon: {
        description: "Ethereum's Beacon Node API (consensus layer): light-client data, finality checkpoints, sync committees.",
      },
    },
  },
  token: {
    level: "node",
    owner: "harness",
    description: "The token standards a network hosts.",
    multi: true,
    defaultSensitive: false,
    values: {
      erc20: { description: "ERC-20 contracts." },
      hts: { description: "Hiero Token Service tokens." },
    },
  },
  topology: {
    level: "scenario",
    owner: "harness",
    description: "How a scenario wires its networks together.",
    defaultSensitive: true,
    values: {
      "direct/two-relays": { description: "A direct CLPR connection between two endpoints, each with its own relay." },
      "direct/single-relay": { description: "A direct CLPR connection served by one multi-chain relay." },
    },
  },
  channel: {
    level: "scenario",
    owner: "harness",
    description:
      "A dedicated channel a curated instance wires on its pair, next to the pair's `main` (catalog/topologies.ts), by its name. " +
      "A case that runs on one requires it, so it binds only where that channel is wired.",
    multi: true,
    defaultSensitive: false,
    values: {
      lifecycle: { description: "A channel of its own for the lifecycle cases, which close it." },
      parallel: { description: "A second channel on the same pair of CLPR services as `main`, active next to it." },
      "single-relay": { description: "A channel both of whose sides one multi-chain relay serves." },
      adversarial: { description: "A channel for replaying and tampering with captured bundles." },
      "adversarial-2": { description: "A second channel, for binding a bundle's proof to its channel." },
      backlog: { description: "A channel that drains a backlog of several bundles; it wedges for good if the backlog can't drain." },
      "close-from-hiero": { description: "A channel the Hiero side closes." },
      "close-from-besu": { description: "A channel the Besu side closes." },
    },
  },
  harness: {
    level: "scenario",
    owner: "harness",
    description:
      "Something the harness does to the system under test, beyond what the products offer. " +
      "Networks the harness doesn't provision provide none of these.",
    multi: true,
    defaultSensitive: false,
    values: {
      "relay-outage": { description: "Stops a relay, by scaling it to zero, and brings it back." },
    },
  },
  env: {
    level: "node",
    owner: "harness",
    description:
      "Who provisions a network. Every network in catalog/networks.ts is local; an external environment's networks declare theirs. " +
      "On an external network an undeclared axis resolves to absent rather than unknown, so no probe ever runs there.",
    defaultSensitive: false,
    values: {
      local: {
        description:
          "Created by the run: fresh chains, and our own relays. A case whose assertions hold only on chains this run " +
          "alone has used requires it: exact totals on shared contracts, a queue or channel nothing else has touched.",
      },
    },
  },
} as const satisfies Record<string, AxisDef>;

/** The `role` axis. Its values live in their product's file: clpr/* in clpr.ts. */
export const ROLE_AXIS = {
  level: "node",
  owner: "harness",
  description: "What a network is to a product.",
  multi: true,
  defaultSensitive: false,
} as const satisfies Omit<AxisDef, "values">;
