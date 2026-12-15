/**
 * Download the coverage.json of the latest run of the same product, shard and
 * lane, for the "changes since the last run" section and the trend, which each
 * report carries forward from its baseline. The primary (no --shard) is the pull
 * request's shape, so its baseline is a push or a stable candidate; a named shard
 * (the nightly primary, `nightly-primary`, or a network shard) also takes a
 * scheduled run. Soft: prints
 * nothing and exits 0 when there is no baseline (first nights, gh missing,
 * expired artifacts).
 *
 * Coverage artifacts are named e2e-coverage-<product>[-<shard>]-<lane>-<category>-<run_id>
 * (e2e-report-reusable.yml), so discovery needs no downloads. Without --shard
 * only the product's single job matches; with it, only that shard's. The
 * listing is newest first, so the search stops at the first page with a match;
 * it goes on to the end of the listing otherwise, because a lost baseline
 * would restart the trend.
 *
 *   npx tsx shared/scripts/coverage/fetch-baseline.ts --product clpr --lane main [--shard <name>] --exclude-run <id> --out <file>
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const repo = process.env.GITHUB_REPOSITORY ?? "";

function latest(product: string, shard: string, lane: string, exclude?: string): { name: string; runId: string } | undefined {
  const categories = shard ? "scheduled|pushed|candidate" : "pushed|candidate";
  const re = new RegExp(`^e2e-coverage-${product}${shard ? `-${shard}` : ""}-${lane}-(?:${categories})-(\\d+)$`);
  let best: { name: string; runId: string } | undefined;
  for (let page = 1; ; page++) {
    // One `<expired>\t<name>` line per artifact: a full page has 100 lines, expired ones included.
    let lines: string[];
    try {
      lines = execFileSync(
        "gh",
        ["api", `repos/${repo}/actions/artifacts?per_page=100&page=${page}`, "-q", ".artifacts[] | [.expired, .name] | @tsv"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      )
        .split("\n")
        .filter(Boolean);
    } catch {
      return best;
    }
    for (const line of lines) {
      const [expired, name] = line.split("\t");
      const m = expired === "false" ? name.match(re) : null;
      if (!m || m[1] === exclude) continue;
      if (!best || BigInt(m[1]) > BigInt(best.runId)) best = { name, runId: m[1] };
    }
    if (best || lines.length < 100) return best;
  }
}

const product = arg("product");
const lane = arg("lane") ?? "main";
const shard = arg("shard") ?? "";
const out = arg("out");
if (!product || !out) {
  console.error("usage: fetch-baseline.ts --product clpr --lane <lane> [--shard <name>] [--exclude-run <id>] --out <file>");
  process.exit(2);
}
const found = latest(product, shard, lane, arg("exclude-run"));
if (found) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-baseline-"));
  try {
    execFileSync("gh", ["run", "download", found.runId, "--repo", repo, "-n", found.name, "-D", dir], { stdio: "ignore" });
    fs.copyFileSync(path.join(dir, "coverage.json"), out);
    console.log(`${out} (run ${found.runId})`);
  } catch {
    // No baseline this time.
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
