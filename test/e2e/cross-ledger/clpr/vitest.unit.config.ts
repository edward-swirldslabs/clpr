import { unitSpecConfig } from "../shared/vitest.unit.base.js";

/**
 * The CLPR scenarios' `unit` suite: the shared library specs plus CLPR's
 * own, so a CLPR run neither runs the other product's specs nor the repo
 * tooling specs (report generation, ref resolution).
 */
export default unitSpecConfig(["shared/lib/**/*.spec.ts", "clpr/**/*.spec.ts"]);
