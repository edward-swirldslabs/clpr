/**
 * Holds the presets (catalog/presets.ts) to the rules that keep a preset meaning what its name says:
 * what it names exists, and the networks it brings up are wired.
 */

import { describe, expect, it } from "vitest";
import { getNetworkDef } from "#catalog/networks.js";
import { PRESETS, type Preset } from "#catalog/presets.js";
import { CURATED } from "#catalog/topologies.js";
import * as clpr from "../../../clpr/scenarios.js";
import { runInstances, selectPresets } from "./resolve.js";

const ALL = Object.entries(PRESETS as Record<string, Preset>);
const CATALOGS = { clpr: clpr.CATALOG };

describe.each(ALL)("preset %s", (id, preset) => {
  it("brings up networks the catalog knows, and names only its product's curated instances, on those networks", () => {
    for (const network of preset.networks) expect(() => getNetworkDef(network)).not.toThrow();
    for (const name of preset.curated ?? []) {
      expect(CURATED[name].product, name).toBe(preset.product);
      for (const network of CURATED[name].endpoints) expect(preset.networks, name).toContain(network);
    }
  });

  it("uses fixture components only on opt-in presets and installs each fixture", () => {
    if (!(preset.fixtureComponents ?? []).length) return;
    expect(preset.enabledByDefault).toBe(false);
    for (const component of preset.fixtureComponents ?? []) expect(preset.components ?? []).toContain(component);
  });

  it("wires every pair of its networks the templates generate", () => {
    const { unwired } = runInstances([{ id, ...preset }], { wiring: CATALOGS[preset.product].wiring });
    expect(unwired).toEqual([]);
  });
});

describe("the default presets", () => {
  it("are the scenario ids every scheduled run has selected", () => {
    expect(selectPresets(clpr.CATALOG.presets).map((p) => p.id)).toEqual([
      "clpr-happy-besu-hiero",
      "clpr-dual-evm-two-relays",
      "clpr-dual-evm-bundle-prefix-backlog",
      "clpr-adversarial-transport",
    ]);
  });
});
