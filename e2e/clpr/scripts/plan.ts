#!/usr/bin/env -S npx tsx
/**
 * CLPR planner CLI — the stage orchestrators query this to resolve networks,
 * create-network commands, wiring, suites, and dry-run plans from the CLPR
 * presets and topologies. See shared/lib/scenarios/planner.ts for the commands.
 * With --profile it plans a run profile instead: shared/scripts/catalog/profile-plan.ts.
 */
import { runPlanner } from "#shared/scenarios/planner.js";
import { CATALOG } from "../scenarios.js";

const argv = process.argv.slice(2);
try {
  if (argv.includes("--profile")) {
    // Loaded only here: it reads the whole test catalog, which the stage subcommands never need.
    const { runProfilePlanner } = await import("../../shared/scripts/catalog/profile-plan.js");
    process.exitCode = await runProfilePlanner(CATALOG, argv);
  } else {
    runPlanner(CATALOG, argv);
  }
} catch (e) {
  process.stderr.write(`Error: ${(e as Error).message}\n`);
  process.exit(1);
}
