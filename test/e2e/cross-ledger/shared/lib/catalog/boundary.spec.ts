import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { PROJECT_DIR } from "../paths.js";
import { productImports } from "./boundary.js";

/** The directories that hold product code. */
const PRODUCTS = ["clpr"];

describe("engine boundary", () => {
  it("keeps every file under shared/lib/catalog/ clear of clpr/, directly or not", () => {
    expect(productImports(PROJECT_DIR, PRODUCTS).map((chain) => chain.join(" → "))).toEqual([]);
  });

  it("reports a direct import, an alias, and one that comes through a shared module", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-boundary-"));
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ imports: { "#clpr/*": "./clpr/lib/*", "#shared/*": "./shared/lib/*" } }),
      "shared/lib/catalog/direct.ts": `import type { X } from "../../../other/lib/x.js";\n`,
      "shared/lib/catalog/alias.ts": `export * from "#clpr/y.js";\n`,
      "shared/lib/catalog/through.ts": `import { helper } from "#shared/helper.js";\n`,
      "shared/lib/catalog/clean.ts": `import * as fs from "fs";\nimport { describe } from "vitest";\nimport { a } from "../clean-helper.js";\n`,
      "shared/lib/helper.ts": `export const helper = () => import("../../clpr/test/z.js");\n`,
      "shared/lib/clean-helper.ts": `export const a = 1;\n`,
      "other/lib/x.ts": `export type X = number;\n`,
      "clpr/lib/y.ts": `export const y = 1;\n`,
      "clpr/test/z.ts": `export const z = 1;\n`,
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }

    expect(productImports(root, [...PRODUCTS, "other"])).toEqual([
      ["shared/lib/catalog/alias.ts", "clpr/lib/y.ts"],
      ["shared/lib/catalog/direct.ts", "other/lib/x.ts"],
      ["shared/lib/catalog/through.ts", "shared/lib/helper.ts", "clpr/test/z.ts"],
    ]);
  });
});
