import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { CAPABILITIES, IMPLEMENTATIONS, type AxisDef } from "#catalog/capabilities.js";
import { PROJECT_DIR } from "../paths.js";

const axes = Object.entries(CAPABILITIES) as [string, AxisDef][];

describe("capability registry", () => {
  it("describes every axis and every value", () => {
    for (const [axis, def] of axes) {
      expect(def.description.trim(), axis).not.toBe("");
      expect(Object.keys(def.values).length, axis).toBeGreaterThan(0);
      for (const [value, valueDef] of Object.entries(def.values)) {
        expect(valueDef.description.trim(), `${axis}:${value}`).not.toBe("");
      }
    }
  });

  it("gives a provisional value an expiry date, and a deprecated one a registered successor", () => {
    for (const [axis, def] of axes) {
      for (const [value, valueDef] of Object.entries(def.values)) {
        const ref = `${axis}:${value}`;
        if (valueDef.status === "provisional") expect(valueDef.expires, ref).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        if (valueDef.status === "deprecated") expect(Object.keys(def.values), ref).toContain(valueDef.replacedBy);
        if (valueDef.replacedBy !== undefined) expect(valueDef.status, ref).toBe("deprecated");
      }
    }
  });

  it("spells values as lowercase paths", () => {
    for (const [axis, def] of axes) {
      for (const value of Object.keys(def.values)) {
        expect(value, `${axis}:${value}`).toMatch(/^[a-z0-9@-]+(\/[a-z0-9@-]+)*$/);
      }
    }
  });

  it("names each verifier <proof>@<host>, where the host is a CLPR service implementation", () => {
    const hosts = Object.keys(CAPABILITIES["clpr-service"].values).map((value) => value.split("/").at(-1));
    for (const verifier of Object.keys(CAPABILITIES.verifier.values)) {
      const [proof, host, ...rest] = verifier.split("@");
      expect(proof, verifier).not.toBe("");
      expect(rest, verifier).toEqual([]);
      expect(hosts, verifier).toContain(host);
    }
  });
});

describe("IMPLEMENTATIONS", () => {
  // The sibling repos this lane pins, and clpr, the mono-repo this harness lives in.
  const pinned = Object.keys(JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, "shared", "e2e-refs.json"), "utf8"))).filter((k) => !k.startsWith("$"));
  const repos = [...pinned, "clpr"];

  it("points every prover and verifier at this mono-repo or a pinned sibling, with at least one path", () => {
    for (const [kind, table] of Object.entries(IMPLEMENTATIONS)) {
      for (const [value, impls] of Object.entries(table)) {
        expect(impls.length, `${kind}:${value}`).toBeGreaterThan(0);
        for (const impl of impls) {
          expect(repos, `${kind}:${value}`).toContain(impl.repo);
          expect(impl.paths.length, `${kind}:${value} in ${impl.repo}`).toBeGreaterThan(0);
          for (const glob of impl.paths) expect(glob, `${kind}:${value}`).not.toMatch(/^\/|\.\./);
        }
      }
    }
  });
});
