#!/usr/bin/env -S npx tsx
/**
 * The networks every suite exercised across the run's shards, for the aggregate job's summary
 * (e2e-report-reusable.yml, job `e2e`): the "Networks exercised" and "Suite routes" sections a shard's own
 * report has (report-networks.ts), over all of them, with a Shard column. A run with one shard gets nothing:
 * that shard's summary, on the same page, has them.
 *
 * Inputs (environment): SHARDS (the plan's shard ids, a JSON array), RUN_ID, LOGS_DIR (where the shards' logs
 * artifacts were downloaded, one directory each, `e2e-logs-[<shard>-]<run id>`), GITHUB_STEP_SUMMARY.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { readShardTests, renderNetworksExercised, renderSuiteRoutes, suiteNamesIn, type ShardTests } from "./report-networks.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const shards = JSON.parse(required("SHARDS")) as unknown;
if (!Array.isArray(shards) || !shards.every((s) => typeof s === "string")) throw new Error(`SHARDS is not a JSON array of shard ids: ${process.env.SHARDS}`);
const runId = required("RUN_ID");
const logsDir = required("LOGS_DIR");
const summaryFile = required("GITHUB_STEP_SUMMARY");

if (shards.length < 2) {
  console.log(`${shards.length} shard: its own summary has the networks its suites exercised.`);
  process.exit(0);
}

// The artifact names of e2e-report-reusable.yml's "Upload artifacts": the primary's carries no shard.
const artifactDir = (shard: string) => path.join(logsDir, `e2e-logs-${shard === "primary" ? "" : `${shard}-`}${runId}`);

/** Why a shard's tests are in no table: no artifact, or no suite in it. */
function whyNoSuites(dir: string): string {
  if (!fs.existsSync(dir)) return "no logs artifact";
  const statusFile = path.join(dir, "setup.status");
  if (!fs.existsSync(statusFile)) return "it stopped before its setup ran";
  const setupExit = fs.readFileSync(statusFile, "utf8").trim();
  return setupExit === "0" ? "its setup passed, and it ran no suite" : `its setup failed, exit ${setupExit}`;
}

const withSuites: ShardTests[] = [];
const left: string[] = [];
for (const shard of shards as string[]) {
  const testsDir = path.join(artifactDir(shard), "tests");
  if (suiteNamesIn(testsDir).length > 0) withSuites.push(readShardTests(testsDir, shard));
  else left.push(`\`${shard}\` (${whyNoSuites(artifactDir(shard))})`);
}

const lines = ["### All shards together", ""];
if (withSuites.length === 0) {
  lines.push(`No shard ran a suite: ${left.join(", ")}.`, "");
} else {
  lines.push(
    `The suites of every shard (${shards.map((s) => `\`${s}\``).join(", ")}) in one set of tables: a suite that ran in several shards is under ❌ for a network where one of its tests failed in any of them. Each shard's own summary has its part, and its failures.`,
    "",
  );
  if (left.length > 0) lines.push(`Not in these tables: ${left.join(", ")}.`, "");
  renderNetworksExercised(lines, { title: "Networks exercised", level: 4 }, withSuites);
  renderSuiteRoutes(lines, { title: "Suite routes", level: 4 }, withSuites);
}
fs.appendFileSync(summaryFile, lines.join("\n") + "\n");
