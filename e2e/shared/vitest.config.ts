import { unitSpecConfig } from "./vitest.unit.base.js";

/**
 * Every unit spec in the repo, the product and the repo tooling
 * (`npm run test:unit`). The scenarios' `unit` suite uses the narrower
 * <product>/vitest.unit.config.ts instead.
 */
export default unitSpecConfig(["shared/**/*.spec.ts", "clpr/**/*.spec.ts"]);
