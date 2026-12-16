import { describe, expect, it } from "vitest";

import { NETWORKS } from "#catalog/networks.js";
import { interfacesOf } from "../catalog/facts.js";
import { chainClients } from "./clients.js";
import { EvmClient } from "./evm.js";
import { HieroEvmClient } from "./hiero-evm.js";
import { HieroHapiClient } from "./hiero-hapi.js";

describe("chainClients", () => {
  it.each(Object.keys(NETWORKS))("gives %s one client per interface it exposes", (id) => {
    const clients = chainClients(id);
    try {
      expect(Object.keys(clients).sort()).toEqual([...interfacesOf(NETWORKS[id])].sort());
    } finally {
      clients.evm?.provider.destroy();
      clients.hapi?.close();
    }
  });

  it("reaches Hiero's EVM through the Hiero EVM client, and every other EVM through the plain one", () => {
    for (const id of Object.keys(NETWORKS)) {
      const { evm, hapi } = chainClients(id);
      if (evm) expect(evm instanceof HieroEvmClient).toBe(NETWORKS[id].facts.vm === "evm/hiero");
      if (evm) expect(evm).toBeInstanceOf(EvmClient);
      if (hapi) expect(hapi).toBeInstanceOf(HieroHapiClient);
      evm?.provider.destroy();
      hapi?.close();
    }
  });

  it("finds a HAPI connection on exactly the networks whose interfaces include hapi", () => {
    for (const def of Object.values(NETWORKS)) {
      expect(def.hapi !== undefined, def.id).toBe(interfacesOf(def).includes("hapi"));
    }
  });

  it("finds a Beacon Node API connection on exactly the networks whose interfaces include beacon", () => {
    for (const def of Object.values(NETWORKS)) {
      expect(def.beacon !== undefined, def.id).toBe(interfacesOf(def).includes("beacon"));
    }
  });
});
