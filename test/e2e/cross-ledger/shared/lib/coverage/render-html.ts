/**
 * `index.html`: one self-contained file (inline CSS, inline script, the
 * report embedded as JSON). No server and no external URLs, so it opens
 * straight from a downloaded artifact.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import type { CoverageReport } from "./model.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** JSON safe to embed in a <script> element: `<` can never close it. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

export function renderHtml(report: CoverageReport): string {
  const css = fs.readFileSync(path.join(HERE, "report.css"), "utf8");
  const js = fs.readFileSync(path.join(HERE, "report-app.js"), "utf8");
  const title = `API surface coverage${report.run.product ? ` — ${report.run.product}` : ""}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title.replace(/[<&]/g, "")}</title>
<style>
${css}
</style>
</head>
<body>
<div class="viz-root" id="app"></div>
<script type="application/json" id="coverage-data">${embedJson(report)}</script>
<script>
${js}
</script>
</body>
</html>
`;
}
