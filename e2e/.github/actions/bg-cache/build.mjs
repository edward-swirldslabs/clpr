// Bundles the action's entry points into the committed dist/ (the runner runs
// dist/*.mjs without installing anything). Run `npm run build:bg-cache` after
// changing src/ and commit the result.
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const actionDir = path.dirname(fileURLToPath(import.meta.url));

await build({
  absWorkingDir: actionDir,
  entryPoints: ["src/main.ts", "src/restore.ts", "src/post.ts"],
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  // Bundled CommonJS dependencies call require(), which ESM output doesn't define.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  legalComments: "none",
  logLevel: "info",
});
