/**
 * Analyze a coverage-inputs directory into coverage.json, index.html and
 * summary.md. Runs offline: point it at a downloaded run's
 * `coverage-inputs` to reproduce that run's report. A baseline (fetch-baseline.ts:
 * the same shard's latest comparable coverage.json) gives the diff and extends its trend.
 *
 *   npx tsx shared/scripts/coverage/analyze.ts --inputs <dir> --out <dir> [--baseline <coverage.json>]
 */
import * as fs from "fs";
import * as path from "path";
import { analyzeInputs } from "#shared/coverage/analyze.js";
import { diffReports } from "#shared/coverage/diff.js";
import type { CoverageReport } from "#shared/coverage/model.js";
import { renderHtml } from "#shared/coverage/render-html.js";
import { renderSummaryMarkdown } from "#shared/coverage/render-md.js";
import { extendTrend } from "#shared/coverage/summary.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): void {
  const inputs = arg("inputs");
  const out = arg("out");
  if (!inputs || !out) {
    console.error("usage: analyze.ts --inputs <coverage-inputs dir> --out <output dir> [--baseline <coverage.json>] [--artifact-url <url>]");
    process.exit(2);
  }
  const report = analyzeInputs(path.resolve(inputs), { log: (m) => console.error(m) });
  const baseline = arg("baseline");
  if (baseline && fs.existsSync(baseline)) {
    const before = JSON.parse(fs.readFileSync(baseline, "utf8")) as CoverageReport;
    report.diff = diffReports(report, before);
    report.trend = extendTrend(before, report.generatedAt);
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "coverage.json"), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(out, "index.html"), renderHtml(report));
  fs.writeFileSync(path.join(out, "summary.md"), renderSummaryMarkdown(report, { artifactUrl: arg("artifact-url") }));
  console.log(path.resolve(out));
}

main();
