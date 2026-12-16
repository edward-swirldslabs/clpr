import { describe, expect, it } from "vitest";
import { PROFILES, profileById } from "#catalog/profiles.js";
import { planProfile, toPlanFile } from "#shared/catalog/planner.js";
import { planArgs } from "./base.js";
import { loadCatalogInput } from "./input.js";
import { parseProfileArgs, planInputs } from "./profile-plan.js";

const input = await loadCatalogInput({ collect: false });

describe("the base's plans", () => {
  it("asks the base's planner for each profile the head plans with flags the planner takes", () => {
    for (const profile of Object.keys(PROFILES)) expect(() => parseProfileArgs(planArgs(profile, "plan.json")), profile).not.toThrow();
  });

  it("plans cross-repo at the base as the head plans it: the pr baseline, with no sibling's focus", () => {
    const args = parseProfileArgs(planArgs("cross-repo", "plan.json"));
    for (const product of input.products!) {
      const base = planProfile(profileById(args.profile)!, { ...input, product }, planInputs(args));
      const head = planProfile(PROFILES["cross-repo"], { ...input, product });
      expect(base.skipped, product.product).toBeUndefined();
      expect(base.focus, product.product).toBeUndefined();
      expect(toPlanFile(base), product.product).toEqual(toPlanFile(head));
    }
  });
});
